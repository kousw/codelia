import { RPC_ERROR_CODE, type RpcErrorCode } from "@codelia/protocol";
import {
	isHomeOrAncestorWorkspace,
	reviewChatRouteForStatus,
	runtimeLocalAutoReview,
} from "../permissions/local-reviewer";
import {
	localReviewModels,
	type RegisteredReviewModel,
	reviewModelLabel,
} from "../permissions/reviewer-models";
import type { RuntimeState } from "../runtime-state";
import { runtimeSandboxModeSnapshot } from "../sandbox/mode";
import { parseRequestParams, sendRequestResult } from "./protocol";
import { sendError } from "./transport";
import { requestUiPick } from "./ui-requests";

const reviewerId = (reviewer: RegisteredReviewModel) =>
	`${reviewer.provider}/${reviewer.model}`;

const oneChoice = (result: { ids: string[] }): string | undefined =>
	Array.isArray(result.ids) && result.ids.length === 1
		? result.ids[0]
		: undefined;

const sourceTag = (
	source: "workspace" | "inherited" | "global_default" | "default",
) => {
	switch (source) {
		case "workspace":
			return "workspace";
		case "inherited":
			return "inherited";
		case "global_default":
			return "global default";
		case "default":
			return "default";
	}
};

const reviewModelSummary = (
	mode: "follow" | "pin" | "off" | "unavailable",
	pinnedId?: string,
) => {
	switch (mode) {
		case "follow":
			return "Follow chat provider";
		case "pin":
			return pinnedId ? `Custom (${pinnedId})` : "Custom";
		case "off":
			return "Off";
		case "unavailable":
			return "Unavailable";
	}
};

export const supportsLocalAutoReviewConfiguration = (state: RuntimeState) =>
	state.effectiveEnvironment.sourcePreset === "tui-local" &&
	!state.effectiveEnvironment.adapters.approvalReviewer &&
	process.geteuid !== undefined;

export const handleAutoReview = async (
	state: RuntimeState,
	id: string,
	raw: unknown,
): Promise<void> => {
	const fail = (
		message: string,
		code: RpcErrorCode = RPC_ERROR_CODE.INVALID_PARAMS,
	) => sendError(id, { code, message });
	if (!supportsLocalAutoReviewConfiguration(state))
		return fail(
			"Local Auto approve settings are unavailable.",
			RPC_ERROR_CODE.METHOD_NOT_FOUND,
		);
	const parsed = parseRequestParams("auto_review.configure", raw);
	if (!parsed.ok) return sendError(id, parsed.error);
	const { action = "pick" } = parsed.params;
	const workspace =
		state.runtimeSandboxRoot ?? state.runtimeWorkingDir ?? process.cwd();
	const local = runtimeLocalAutoReview(state);
	const status = async () =>
		sendRequestResult(
			"auto_review.configure",
			id,
			local.status(workspace, await reviewChatRouteForStatus(state, workspace)),
		);
	if (action === "status") return status();
	try {
		if (action === "off") {
			await state.withAdmissionLock(async () =>
				local.configuration(workspace).disable(),
			);
			return status();
		}
		if (action === "auto") {
			const context = state.approvalContext();
			const result = await state.withAdmissionLock(async () => {
				if (state.activeRunId) return "busy" as const;
				const currentWorkspace =
					state.runtimeSandboxRoot ?? state.runtimeWorkingDir ?? process.cwd();
				if (
					currentWorkspace !== workspace ||
					state.approvalContext() !== context
				)
					return "expired" as const;
				if (isHomeOrAncestorWorkspace(currentWorkspace)) return "home" as const;
				local
					.configuration(currentWorkspace)
					.enable({ ensureDefaultReviewModel: true });
				return "ok" as const;
			});
			if (result === "busy")
				return fail(
					"Wait for the current run to finish before configuring Auto approve.",
					RPC_ERROR_CODE.RUNTIME_BUSY,
				);
			if (result === "expired")
				return fail("Auto approve setup expired. Retry the command.");
			if (result === "home")
				return fail(
					"Enabling Auto approve for your home directory (or a parent directory containing it) requires interactive confirmation. Run /auto-approve to review the warning.",
				);
			return status();
		}
		if (state.activeRunId)
			return fail(
				"Wait for the current run to finish before configuring Auto approve.",
				RPC_ERROR_CODE.RUNTIME_BUSY,
			);
		if (!state.uiCapabilities?.supports_pick)
			return fail("Auto approve setup requires a client with picker support.");

		const config = local.configuration(workspace);
		const context = state.approvalContext();
		const signal = state.approvalSignal(config.signal);
		const sandboxMode = (
			await runtimeSandboxModeSnapshot(state.sandboxMode, workspace)
		).value;
		const fullAccessSupersedesApproval = sandboxMode === "full-access";
		const modelSummary = reviewModelSummary(
			config.reviewModelMode,
			config.savedPinnedId,
		);

		if (action === "global") {
			const globalPick = await requestUiPick(
				state,
				{
					title: "Auto approve (global settings)",
					message: [
						`Default mode: ${config.globalDefaultMode === "auto" ? "Auto" : "Ask"} · Review model: ${modelSummary}`,
						"Default mode applies to workspaces without a workspace override (home directory ~ always requires explicit workspace opt-in). Review model applies across all Auto approve workspaces.",
						...(fullAccessSupersedesApproval
							? [
									"Note: Sandbox mode is full-access, so operations run without confirmation (except explicit deny rules) and Auto approve settings have no effect in this workspace. Use /sandbox to switch to a confined sandbox.",
								]
							: []),
					].join("\n"),
					items: [
						{
							id: "default_mode",
							label: `Default mode (${config.globalDefaultMode === "auto" ? "Auto" : "Ask"})`,
							detail:
								"Default approval mode for workspaces without a workspace override",
						},
						{
							id: "review_model",
							label: `Review model (${modelSummary})`,
							detail:
								"Provider-based or pinned review model for escalations & extra write roots",
						},
					],
				},
				signal,
			);
			if (signal.aborted || !globalPick || globalPick.ids?.length === 0)
				return status();
			const section = oneChoice(globalPick);
			if (section === "default_mode") {
				const modePick = await requestUiPick(
					state,
					{
						title: "Select global default Auto approve mode",
						message:
							"Applied to workspaces without a workspace override. Home directory (~) always defaults to Ask.",
						items: [
							{
								id: "ask",
								label:
									config.globalDefaultMode === "ask" ? "Ask (current)" : "Ask",
								detail: "Require confirmation by default in new workspaces",
							},
							{
								id: "auto",
								label:
									config.globalDefaultMode === "auto"
										? "Auto (current)"
										: "Auto",
								detail:
									"Auto-run confined shell commands by default (except home directory ~)",
							},
						],
					},
					signal,
				);
				if (signal.aborted || !modePick || modePick.ids?.length === 0)
					return status();
				const nextDefault = oneChoice(modePick);
				if (nextDefault !== "ask" && nextDefault !== "auto")
					return fail("Select ask or auto.");
				const saved = await state.withAdmissionLock(async () => {
					if (
						signal.aborted ||
						state.activeRunId ||
						state.approvalContext() !== context
					)
						return false;
					config.setGlobalDefault(nextDefault, {
						ensureDefaultReviewModel: true,
					});
					return true;
				});
				if (!saved)
					return fail("Auto approve setup expired. Reopen the picker.");
				return status();
			}
			if (section === "review_model") {
				const modelPick = await requestUiPick(
					state,
					{
						title: "Select global Auto approve review model",
						message:
							"Shared across all Auto approve workspaces for escalations and extra write roots.",
						items: [
							{
								id: "follow",
								label:
									config.reviewModelMode === "follow"
										? "Follow chat provider (default) (current)"
										: "Follow chat provider (default)",
								detail:
									"Use each chat provider's registered review model when available",
							},
							{
								id: "off",
								label:
									config.reviewModelMode === "off"
										? "Off (no review model) (current)"
										: "Off (no review model)",
								detail:
									"Never call a review model; always ask for escalations & extra write roots",
							},
							...localReviewModels.map((entry) => {
								const entryId = reviewerId(entry);
								const baseLabel = reviewModelLabel(entry);
								return {
									id: entryId,
									label:
										config.reviewModelMode === "pin" &&
										config.savedPinnedId === entryId
											? `${baseLabel} (current)`
											: baseLabel,
								};
							}),
						],
					},
					signal,
				);
				if (signal.aborted || !modelPick || modelPick.ids?.length === 0)
					return status();
				const selected = oneChoice(modelPick);
				let nextSelection:
					| { mode: "follow" }
					| { mode: "off" }
					| { mode: "pin"; reviewer: RegisteredReviewModel };
				if (selected === "follow") {
					nextSelection = { mode: "follow" };
				} else if (selected === "off") {
					nextSelection = { mode: "off" };
				} else {
					const reviewer = localReviewModels.find(
						(entry) => reviewerId(entry) === selected,
					);
					if (!reviewer)
						return fail(
							"Select follow, off, or one registered Auto approve model.",
						);
					nextSelection = { mode: "pin", reviewer };
				}
				const saved = await state.withAdmissionLock(async () => {
					if (
						signal.aborted ||
						state.activeRunId ||
						state.approvalContext() !== context
					)
						return false;
					config.setReviewModel(nextSelection);
					return true;
				});
				if (!saved)
					return fail("Auto approve setup expired. Reopen the picker.");
				return status();
			}
			return fail("Select default_mode or review_model.");
		}

		// Workspace mode picker (`action === "pick"`): Ask / Auto [/ Reset workspace override]
		if (config.workspaceConfigError) throw config.workspaceConfigError;
		const isHome = isHomeOrAncestorWorkspace(workspace);
		const currentLabel = `${config.workspaceMode === "auto" ? "Auto" : "Ask"} (${sourceTag(config.workspaceSource)})`;
		const messageLines = [
			`Current: ${currentLabel} · Review model: ${modelSummary} · Sandbox: ${sandboxMode}`,
			"Use /auto-approve global to change the global default mode or review model.",
			...(fullAccessSupersedesApproval
				? [
						"Note: Sandbox mode is full-access, so operations run without confirmation (except explicit deny rules) and Auto approve settings have no effect here. Use /sandbox to switch to a confined sandbox.",
					]
				: []),
			...(isHome
				? [
						"Warning: This workspace covers your entire home directory, including nested projects and shell config files.",
					]
				: []),
		];
		const fallbackModeLabel = config.fallbackMode === "auto" ? "Auto" : "Ask";
		const resetItem =
			config.fallbackSource === "inherited"
				? {
						id: "reset",
						label: `Use parent worktree (${fallbackModeLabel})`,
						detail:
							"Remove this workspace override and inherit the parent checkout",
					}
				: {
						id: "reset",
						label: `Use global default (${fallbackModeLabel})`,
						detail: "Remove this workspace override and follow global default",
					};
		const items = [
			{
				id: "ask",
				label: config.workspaceMode === "ask" ? "Ask (current)" : "Ask",
				detail:
					"Require explicit confirmation for unapproved shell commands in this workspace",
			},
			{
				id: "auto",
				label: config.workspaceMode === "auto" ? "Auto (current)" : "Auto",
				detail:
					"Auto-run confined shell commands in this workspace (uses global review model for escalations)",
			},
			...(config.hasWorkspaceOverride ? [resetItem] : []),
		];
		const modePick = await requestUiPick(
			state,
			{
				title: "Auto approve (this workspace)",
				message: messageLines.join("\n"),
				items,
			},
			signal,
		);
		if (signal.aborted || !modePick || modePick.ids?.length === 0)
			return status();
		const mode = oneChoice(modePick);
		if (mode !== "ask" && mode !== "auto" && mode !== "reset")
			return fail("Select ask, auto, or reset.");
		const saved = await state.withAdmissionLock(async () => {
			if (
				signal.aborted ||
				state.activeRunId ||
				state.approvalContext() !== context
			)
				return false;
			if (mode === "ask") config.disable();
			else if (mode === "auto")
				config.enable({ ensureDefaultReviewModel: true });
			else config.resetToDefault(config.fallbackMode);
			return true;
		});
		if (!saved) return fail("Auto approve setup expired. Reopen the picker.");
		return status();
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		if (code === "review_config_symlink_redirect")
			return fail(
				"Could not save Auto approve settings because the user config directory uses a symbolic link. Use a real directory at the default location or a config directory outside the workspace.",
			);
		if (code === "review_config_inside_workspace")
			return fail(
				"Could not save Auto approve settings because the user config directory is inside this workspace. Use the default home config or a config directory outside the workspace.",
			);
		if (code === "review_config_unsafe_directory")
			return fail(
				"Could not save Auto approve settings because the user config directory permissions or ownership are unsafe.",
			);
		if (code === "review_config_changed")
			return fail(
				"Auto approve settings changed while the picker was open. Reopen the picker.",
			);
		return fail(
			"Could not save Auto approve settings. Check the private user config or reopen the picker.",
		);
	}
};
