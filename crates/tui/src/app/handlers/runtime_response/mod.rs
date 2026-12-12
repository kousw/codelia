mod apply;
mod auto_review;
mod client_tools;
mod components;
mod context_inspect;
mod formatters;
mod image;
mod mcp;
mod model;
mod panel_builders;
mod replay;
mod run_control;
pub(crate) mod sandbox;
mod session;
mod shell_snapshot;
mod skills;
mod startup;
mod steer;
mod tasks;
pub(crate) mod telemetry;
#[cfg(test)]
mod tests;
mod worktree;

use self::formatters::push_rpc_error;
use crate::app::handlers;
use crate::app::handlers::theme::apply_theme_from_name;
use crate::app::runtime::{parse_runtime_output_with_history, RpcResponse, RuntimeTx};
use crate::app::state::LogKind;
use crate::app::{AppState, PendingRpc, PendingRpcSlot};
use crate::protocol::{methods, InitializeResult, InitializeResultShellSandboxIssue};
use std::sync::mpsc::Receiver;
use std::sync::mpsc::TryRecvError;

pub(crate) type RuntimeReceiver = Receiver<String>;

pub(super) use formatters::push_shell_stream_preview;
#[cfg(test)]
pub(crate) use formatters::{push_bang_stream_preview, truncate_bang_preview_line};
#[cfg(test)]
pub(crate) use run_control::handle_run_start_response;

const MAX_RUNTIME_LINES_PER_TICK: usize = 300;

pub(crate) fn can_auto_start_initial_message(app: &AppState) -> bool {
    if app.rpc_pending.has_auto_start_blockers()
        || !app.pending_prompt_queue.is_empty()
        || app.dispatching_prompt.is_some()
    {
        return false;
    }
    handlers::can_dispatch_prompt_now(app)
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct RuntimeDrainOutcome {
    pub(crate) needs_redraw: bool,
    pub(crate) hit_cap: bool,
    pub(crate) readers_closed: bool,
}

#[cfg(test)]
pub(crate) fn process_runtime_messages(
    app: &mut AppState,
    rx: &RuntimeReceiver,
    tx: &mut dyn RuntimeTx,
) -> bool {
    drain_runtime_messages(app, rx, tx, apply_runtime_msg).needs_redraw
}

pub(crate) use apply::apply_runtime_msg;

pub(crate) fn drain_runtime_messages(
    app: &mut AppState,
    rx: &RuntimeReceiver,
    tx: &mut dyn RuntimeTx,
    mut apply: impl FnMut(&mut AppState, crate::app::runtime::RuntimeMsg, &mut dyn RuntimeTx) -> bool,
) -> RuntimeDrainOutcome {
    let mut needs_redraw = false;
    let mut processed = 0usize;
    let mut readers_closed = false;
    while processed < MAX_RUNTIME_LINES_PER_TICK {
        match rx.try_recv() {
            Ok(line) => {
                processed += 1;
                let prefix = codelia_runtime_client::RUNTIME_STDERR_PREFIX;
                let line = match (
                    app.remote.as_mut(),
                    line.strip_prefix(prefix)
                        .and_then(|line| line.strip_prefix(' ')),
                ) {
                    (Some(remote), Some(stderr)) if remote.awaiting_initialize => {
                        remote.record_startup_stderr(stderr);
                        continue;
                    }
                    (Some(_), Some(stderr)) => {
                        let stderr = codelia_runtime_client::sanitize_remote_display(stderr);
                        if stderr.starts_with(prefix) {
                            stderr
                        } else {
                            format!("{prefix} {stderr}")
                        }
                    }
                    _ => line,
                };
                // Applying a line can change the history slot or active run for the next line.
                let msg = parse_runtime_output_with_history(
                    &line,
                    app.rpc_pending.has_slot(PendingRpcSlot::SessionHistory),
                    app.runtime_info.active_run_id.as_deref(),
                );
                if apply(app, msg, tx) {
                    needs_redraw = true;
                }
            }
            Err(TryRecvError::Empty) => break,
            Err(TryRecvError::Disconnected) => {
                readers_closed = true;
                break;
            }
        }
    }
    let hit_cap = processed == MAX_RUNTIME_LINES_PER_TICK;
    app.perf.record_runtime_drain(processed, hit_cap);
    if hit_cap {
        // Keep the UI responsive under heavy runtime output by yielding each tick.
        needs_redraw = true;
    }
    RuntimeDrainOutcome {
        needs_redraw,
        hit_cap,
        readers_closed,
    }
}

fn handle_initialize_response(
    app: &mut AppState,
    response: RpcResponse,
    tx: &mut dyn RuntimeTx,
    resume_scope: Option<crate::protocol::SessionListScope>,
) {
    if let Some(error) = response.error {
        push_rpc_error(app, "initialize", &error);
        return;
    }
    let Some(result) = response.result else {
        return;
    };
    if let Some(result) = decode_response_result::<methods::Initialize>(app, result) {
        apply_initialize_result(app, &result);
        request_current_checkout(app, tx);
        if let Some(scope) = resume_scope {
            crate::app::handlers::panels::request_session_list(app, tx, scope);
        }
    }
}

fn decode_response_result<R: crate::protocol::ClientRequest>(
    app: &mut AppState,
    result: serde_json::Value,
) -> Option<R::Result> {
    match crate::protocol::decode_result::<R>(result) {
        Ok(result) => Some(result),
        Err(error) => {
            push_protocol_mismatch(app, &error);
            None
        }
    }
}

pub(super) fn push_protocol_mismatch(app: &mut AppState, error: &crate::protocol::DecodeError) {
    app.push_line(LogKind::Error, error.to_string());
}

pub(crate) fn request_current_checkout(app: &mut AppState, tx: &mut dyn RuntimeTx) {
    if app.runtime_info.supports_worktree_management {
        worktree::request_checkout(app, tx);
    }
}

pub(crate) fn apply_initialize_result(app: &mut AppState, result: &InitializeResult) {
    if let Some(providers) = &result.model_providers {
        app.runtime_info.model_providers = providers.clone();
    }

    let mut show_settings = false;
    if let Some(sandbox) = result
        .sandbox_mode
        .as_ref()
        .filter(|_| app.remote.is_none())
    {
        let mode = sandbox.value.as_str();
        if matches!(mode, "readonly" | "workspace-write" | "full-access") {
            app.runtime_info.sandbox_mode = Some(mode.to_owned());
            let legacy = sandbox.legacy.as_ref().map(|legacy| legacy.as_str());
            if legacy == Some("full-access") {
                app.push_line(LogKind::Status, format!("Sandbox mode is {mode}. To disable OS isolation and run without confirmation (except explicit deny rules), use /sandbox full-access or restart with --sandbox-mode full-access."));
            } else {
                let note = match legacy {
                    Some("trusted") => Some("legacy trusted"),
                    Some("minimal") => Some("legacy minimal"),
                    _ => None,
                };
                startup::push_setting(app, "Sandbox", mode, note);
                show_settings = mode != "full-access";
            }
            if mode == "full-access" {
                app.push_line(
                    LogKind::Status,
                    "Shell commands run with your user permissions without OS isolation, and operations run without confirmation (except explicit deny rules); Auto approve settings have no effect in full-access. Use /sandbox workspace-write (or restart with --sandbox-mode workspace-write) to restore OS isolation and approval.",
                );
            }
        }
    }

    if result.shell_sandbox_issue
        == Some(InitializeResultShellSandboxIssue::WindowsNativeUnqualified)
    {
        app.push_line(
            LogKind::Status,
            "Confined shell unavailable on this Windows host. MXC may retain access granted by Windows ACLs, including local IPC. This configuration has not qualified for native execution.",
        );
    }

    if let Some(tui) = &result.tui {
        if !app.cli_color_scheme_override {
            if let Some(scheme) = tui.color_scheme.as_ref() {
                crate::app::theme::apply_color_scheme(scheme.as_str());
            }
        }
        if let Some(theme_name) = tui.theme.as_deref() {
            let _ = apply_theme_from_name(theme_name);
        }
        if !app.cli_image_protocol_override {
            if let Some(protocol) = tui.image_protocol.as_ref() {
                app.image_preview.policy = crate::app::image_preview::PreviewPolicy::from_request(
                    Some(protocol.as_str()),
                    app.terminal_uses_alternate_screen,
                );
            }
        }
    }

    let local = result.local_host.as_ref();
    let tui = result.tui.as_ref();
    let reviewer_state = local
        .and_then(|host| host.auto_review.as_ref())
        .or_else(|| tui.and_then(|tui| tui.auto_review.as_ref()))
        .map(|state| state.as_str());
    let reviewer_issue = local
        .and_then(|host| host.auto_review_issue.as_ref())
        .or_else(|| tui.and_then(|tui| tui.auto_review_issue.as_ref()))
        .map(|issue| issue.as_str());
    let confined_enabled = local
        .and_then(|host| host.auto_review_confined_launch_enabled)
        .or_else(|| tui.and_then(|tui| tui.auto_review_confined_launch_enabled));
    let confined_issue = local
        .and_then(|host| host.auto_review_confined_launch_issue.as_ref())
        .or_else(|| tui.and_then(|tui| tui.auto_review_confined_launch_issue.as_ref()))
        .map(|issue| issue.as_str());
    let inherited = local
        .and_then(|host| host.auto_review_confined_launch_inherited)
        .or_else(|| tui.and_then(|tui| tui.auto_review_confined_launch_inherited));
    app.auto_review_confined_launch_inherited =
        inherited == Some(true) && confined_enabled != Some(false);
    if show_settings
        && confined_enabled == Some(false)
        && confined_issue.is_none()
        && reviewer_issue.is_none()
    {
        startup::push_setting(app, "Auto approve", "off", Some("this workspace"));
    } else if !auto_review::push_confined_status(
        app,
        reviewer_state,
        None,
        None,
        confined_enabled,
        confined_issue,
        reviewer_issue,
    ) {
        let message = match reviewer_state {
            Some(state @ ("active" | "off")) if show_settings => {
                let active = state == "active";
                let note =
                    (active && app.auto_review_confined_launch_inherited).then_some("inherited");
                startup::push_setting(app, "Auto approve", if active { "on" } else { "off" }, note);
                None
            }
            Some("off") => Some("Auto approve is off."),
            Some("active") => Some(auto_review::active_message(app)),
            Some("unavailable") => Some(auto_review::unavailable_message(reviewer_issue)),
            _ => None,
        };
        if let Some(message) = message {
            app.push_line(LogKind::Status, message);
        }
    }

    if let Some(caps) = &result.server_capabilities {
        apply_server_capabilities(app, caps);
    } else if app.remote.is_some() {
        reset_remote_capabilities(app);
    }
}

pub(crate) fn reset_remote_capabilities(app: &mut AppState) {
    apply_server_capabilities(app, &Default::default());
}

fn apply_server_capabilities(app: &mut AppState, caps: &crate::protocol::ServerCapabilities) {
    let remote = app.remote.is_some();
    let info = &mut app.runtime_info;
    // Omitted flags can be retained only for legacy local initialization.
    for (flag, target) in [
        (caps.supports_mcp_list, &mut info.supports_mcp_list),
        (caps.supports_mcp_reload, &mut info.supports_mcp_reload),
        (caps.supports_skills_list, &mut info.supports_skills_list),
        (
            caps.supports_context_inspect,
            &mut info.supports_context_inspect,
        ),
        (caps.supports_tool_call, &mut info.supports_tool_call),
        (caps.supports_shell_exec, &mut info.supports_shell_exec),
        (caps.supports_shell_tasks, &mut info.supports_shell_tasks),
        (caps.supports_shell_detach, &mut info.supports_shell_detach),
        (caps.supports_tasks, &mut info.supports_tasks),
        (caps.supports_theme_set, &mut info.supports_theme_set),
        (
            caps.supports_image_generation,
            &mut info.supports_image_generation,
        ),
    ] {
        if let Some(value) = flag.or_else(|| remote.then_some(false)) {
            *target = value;
        }
    }
    info.supports_telemetry = caps.supports_telemetry.unwrap_or(false);
    info.supports_model_ultrafast = caps.supports_model_ultrafast.unwrap_or(false);
    info.supports_scoped_logout = caps.supports_scoped_logout.unwrap_or(false);
    info.supports_session_list_repository = caps.supports_session_list_repository.unwrap_or(false);
    info.supports_worktree_management = caps.supports_worktree_management.unwrap_or(false);
    info.supports_sandbox_mode_management = caps.supports_sandbox_mode_management.unwrap_or(false);
    info.supports_shell_snapshot = caps.supports_shell_snapshot.unwrap_or(false);
    info.supports_session_lifecycle = caps.supports_session_lifecycle.unwrap_or(false);
    info.supports_auto_review_configure = caps.supports_auto_review_configure.unwrap_or(false);
    info.supports_project_allow_trust = caps.supports_project_allow_trust.unwrap_or(false);
    info.supports_permissions_rw = caps.supports_permissions_rw.unwrap_or(false);
    info.supports_ui_requests = caps.supports_ui_requests.unwrap_or(false);
    info.supports_structured_approval = caps.supports_structured_approval.unwrap_or(false);
    info.attachment_upload_limits = caps
        .attachment_upload_limits
        .as_ref()
        .and_then(crate::app::state::upload::UploadLimits::from_wire);
    info.supports_attachment_upload =
        caps.supports_attachment_upload == Some(true) && info.attachment_upload_limits.is_some();
    info.supports_run_steer = caps.supports_run_steer.unwrap_or(false);
    app.goal.supported = caps.supports_goals == Some(true);
}

#[cfg(test)]
fn initialize_result(mut fields: serde_json::Value) -> InitializeResult {
    fields["protocol_version"] = serde_json::json!("0");
    fields["server"] = serde_json::json!({"name": "runtime", "version": "test"});
    serde_json::from_value(fields).expect("initialize result")
}

#[cfg(test)]
mod scoped_logout_tests {
    use super::*;

    #[test]
    fn remote_initialize_clears_omitted_capabilities() {
        let mut app = AppState {
            remote: Some(crate::app::RemoteConnection::new(
                codelia_runtime_client::RemoteTarget::parse("fixture").unwrap(),
            )),
            ..AppState::default()
        };
        apply_initialize_result(
            &mut app,
            &initialize_result(serde_json::json!({
                "server_capabilities": {"supports_shell_tasks": true}
            })),
        );
        assert!(app.runtime_info.supports_shell_tasks);
        apply_initialize_result(
            &mut app,
            &initialize_result(serde_json::json!({
                "server_capabilities": {"supports_worktree_management": true}
            })),
        );
        assert!(!app.runtime_info.supports_shell_tasks);
        assert!(app.runtime_info.supports_worktree_management);
    }

    #[test]
    fn local_auto_review_status_is_visible_on_initialize() {
        let mut app = AppState::default();
        for (status, message) in [
            ("off", "Auto approve is off."),
            ("active", "Auto approve is on."),
            (
                "unavailable",
                "Auto approve is unavailable. Check the user settings.",
            ),
        ] {
            apply_initialize_result(
                &mut app,
                &initialize_result(serde_json::json!({"tui": {"auto_review": status}})),
            );
            assert_eq!(app.log.last().unwrap().plain_text(), message);
        }
    }

    #[test]
    fn initialize_reads_inherited_auto_approve_from_local_host_or_tui() {
        for field in ["local_host", "tui"] {
            let mut app = AppState::default();
            let mut fields = serde_json::json!({
                "server_capabilities": {"supports_worktree_management": true}
            });
            fields[field] = serde_json::json!({
                "auto_review": "active",
                "auto_review_confined_launch_enabled": true,
                "auto_review_confined_launch_inherited": true
            });
            apply_initialize_result(&mut app, &initialize_result(fields));
            assert!(app.runtime_info.supports_worktree_management);
            assert!(app.auto_review_confined_launch_inherited);
            assert_eq!(
                app.log.last().unwrap().plain_text(),
                "Auto approve is on (inherited)."
            );

            apply_initialize_result(
                &mut app,
                &initialize_result(serde_json::json!({
                    "local_host": {"auto_review": "off", "auto_review_confined_launch_enabled": false},
                    "server_capabilities": {}
                })),
            );
            assert!(!app.runtime_info.supports_worktree_management);
            assert!(!app.auto_review_confined_launch_inherited);
            assert_eq!(
                app.log.last().unwrap().plain_text(),
                "Auto approve is off for this workspace."
            );
        }
    }

    #[test]
    fn unavailable_auto_review_identifies_the_selection_issue() {
        let mut app = AppState::default();
        apply_initialize_result(
            &mut app,
            &initialize_result(serde_json::json!({
                "tui": {"auto_review": "unavailable", "auto_review_issue": "unregistered_review_model"}
            })),
        );
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("Choose a registered provider and model."));
    }

    #[test]
    fn initialize_surfaces_auto_review_authentication_and_migration_issues() {
        for (issue, message) in [
            (
                "review_auth_incompatible",
                "The Auto approve review model does not support the current authentication method.",
            ),
            (
                "review_reconfigure_required",
                "Run /auto-approve global to update your saved Auto approve review model settings.",
            ),
        ] {
            let mut app = AppState::default();
            apply_initialize_result(
                &mut app,
                &initialize_result(serde_json::json!({
                    "tui": {"auto_review": "unavailable", "auto_review_issue": issue}
                })),
            );
            assert_eq!(app.log.last().unwrap().plain_text(), message);
        }
    }

    #[test]
    fn scoped_logout_requires_an_explicit_runtime_capability() {
        let mut app = AppState::default();
        for (capabilities, expected) in [
            (serde_json::json!({"supports_scoped_logout": true}), true),
            (serde_json::json!({"supports_theme_set": true}), false),
        ] {
            apply_initialize_result(
                &mut app,
                &initialize_result(serde_json::json!({"server_capabilities": capabilities})),
            );
            assert_eq!(app.runtime_info.supports_scoped_logout, expected);
        }
    }
}

fn handle_rpc_response(app: &mut AppState, response: RpcResponse, tx: &mut dyn RuntimeTx) -> bool {
    if crate::app::goal::handle_response(app, &response) {
        return true;
    }
    if let Some(pending) = app.rpc_pending.take(&response.id) {
        match pending {
            PendingRpc::Initialize { resume_scope } => {
                handle_initialize_response(app, response, tx, resume_scope)
            }
            PendingRpc::SessionList { scope } => {
                session::handle_session_list_response(app, response, scope)
            }
            PendingRpc::SessionUpdate => session::handle_session_update_response(app, response),
            PendingRpc::SessionHistory => session::handle_session_history_response(app, response),
            PendingRpc::SessionOpen => session::handle_session_open_response(app, response, tx),
            PendingRpc::ModelList { mode, scope } => {
                model::handle_model_list_response(app, mode, scope, response)
            }
            PendingRpc::ModelSet => model::handle_model_set_response(app, response),
            PendingRpc::McpList { detail_id } => {
                mcp::handle_mcp_list_response(app, response, detail_id.as_deref())
            }
            PendingRpc::McpReload => mcp::handle_mcp_reload_response(app, response),
            PendingRpc::WorktreeList => worktree::handle_list(app, response),
            PendingRpc::WorktreeCheckout => worktree::handle_checkout(app, response),
            PendingRpc::WorktreeCreate { refresh } => {
                worktree::handle_create(app, response, tx, refresh)
            }
            PendingRpc::WorktreeRemove { refresh } => {
                worktree::handle_remove(app, response, tx, refresh)
            }
            PendingRpc::WorktreePrune { refresh } => {
                worktree::handle_prune(app, response, tx, refresh)
            }
            PendingRpc::SkillsList { query, scope } => {
                skills::handle_skills_list_response(app, response, query, scope)
            }
            PendingRpc::ContextInspect => {
                context_inspect::handle_context_inspect_response(app, response)
            }
            PendingRpc::TelemetryGet => telemetry::handle_telemetry_get_response(app, response),
            PendingRpc::Logout => run_control::handle_logout_response(app, response),
            PendingRpc::ShellExec => run_control::handle_shell_exec_response(app, response),
            PendingRpc::ShellStart => run_control::handle_shell_start_response(app, response, tx),
            PendingRpc::ShellWait => run_control::handle_shell_wait_response(app, response),
            PendingRpc::ShellDetach => run_control::handle_shell_detach_response(app, response),
            PendingRpc::ShellSnapshotStatus => shell_snapshot::handle_status(app, response),
            PendingRpc::ShellSnapshotReload => shell_snapshot::handle_reload(app, response),
            PendingRpc::ShellSnapshotSetMode => shell_snapshot::handle_set_mode(app, response),
            PendingRpc::TaskList => tasks::handle_task_list_response(app, response),
            PendingRpc::TaskStatus => tasks::handle_task_status_response(app, response),
            PendingRpc::TaskCancel => tasks::handle_task_cancel_response(app, response),
            PendingRpc::ThemeSet => run_control::handle_theme_set_response(app, response),
            PendingRpc::SandboxGet => sandbox::apply_sandbox_response(app, response),
            PendingRpc::SandboxCommand(action) => {
                sandbox::handle_sandbox_command_response(app, action, response)
            }
            PendingRpc::SandboxSet => sandbox::handle_sandbox_set_response(app, response),
            PendingRpc::AutoReview => auto_review::handle(app, response),
            PendingRpc::ShellRules(operation) => {
                handlers::shell_rules::response(app, operation, response)
            }
            PendingRpc::ImageModelGet => {
                image::model::<crate::protocol::methods::ImageModelGet>(app, response, |status| {
                    (status.message, status.state.as_str() == "unavailable")
                });
            }
            PendingRpc::ImageModelConfigure => {
                image::model::<crate::protocol::methods::ImageModelConfigure>(
                    app,
                    response,
                    |status| {
                        (
                            status.message,
                            status
                                .state
                                .as_ref()
                                .is_some_and(|state| state.as_str() == "unavailable"),
                        )
                    },
                );
            }
            PendingRpc::ImageArtifact {
                artifact_id,
                preview_revision,
            } => image::artifact(app, response, &artifact_id, preview_revision),
            PendingRpc::RunStart => {
                if run_control::handle_run_start_response(app, response) {
                    sandbox::request_remote_sandbox(app, tx);
                }
            }
            PendingRpc::RunSteer { client_steer_id } => {
                run_control::handle_run_steer_response(app, client_steer_id, response)
            }
            PendingRpc::RunCancel => run_control::handle_run_cancel_response(app, response),
            PendingRpc::Upload(pending) => {
                crate::app::handlers::command::upload::handle_response(app, pending, &response, tx);
            }
        }
        return true;
    }

    if let Some(error) = response.error {
        push_rpc_error(app, "rpc", &error);
        return true;
    }
    if let Some(result) = response.result {
        if app.enable_debug_print {
            app.push_line(LogKind::Rpc, format!("rpc result: {result}"));
        }
        return true;
    }

    false
}

#[cfg(test)]
mod worktree_tests;
