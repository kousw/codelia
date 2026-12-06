use super::formatters::push_rpc_error;
use crate::app::runtime::{send_request, RpcResponse, RuntimeTx};
use crate::app::state::{LogKind, PickDialogItem};
use crate::app::{
    AppState, LocalPanel, PendingRpc, PendingRpcSlot, SandboxCommandRpc, SandboxPickerState,
};
use crate::protocol::{
    decode_result, methods, LitProject, SandboxGetParams, SandboxGetResult, SandboxMode,
    SandboxProjectChange, SandboxProjectChangeBlock, SandboxSetErrorData,
    SandboxSetErrorDataReason, SandboxSetParams,
};

pub(crate) fn send_sandbox_get(tx: &mut dyn RuntimeTx) -> Result<String, String> {
    let id = tx.next_id();
    send_request::<methods::SandboxGet>(tx, &id, &SandboxGetParams {})
        .map_err(|_| "Could not send sandbox.get to the runtime.".to_owned())?;
    Ok(id)
}

pub(crate) fn send_sandbox_set(
    tx: &mut dyn RuntimeTx,
    mode: SandboxMode,
) -> Result<String, String> {
    let id = tx.next_id();
    let params = SandboxSetParams {
        scope: LitProject,
        mode,
    };
    send_request::<methods::SandboxSet>(tx, &id, &params)
        .map_err(|_| "Could not send sandbox.set to the runtime.".to_owned())?;
    Ok(id)
}

fn record_sandbox(app: &mut AppState, sandbox: SandboxGetResult) {
    app.runtime_info.sandbox_mode = Some(sandbox.effective.value.as_str().to_owned());
    if let Some(remote) = &mut app.remote {
        remote.confirm_sandbox(sandbox);
    }
}

pub(crate) fn apply_sandbox_response(app: &mut AppState, response: RpcResponse) {
    let sandbox = response
        .result
        .and_then(|result| decode_result::<methods::SandboxGet>(result).ok());
    if let (Some(sandbox), None) = (sandbox, response.error) {
        record_sandbox(app, sandbox);
    } else if app.remote.is_some() {
        app.push_line(
            LogKind::Status,
            "Remote sandbox mode could not be confirmed by sandbox.get.",
        );
    }
}

fn block_reason_message(reason: &SandboxProjectChangeBlock) -> &'static str {
    match reason {
        SandboxProjectChangeBlock::RuntimeBusy => {
            "Wait for the current run to finish before changing sandbox mode."
        }
        SandboxProjectChangeBlock::CliOverride => {
            "Locked by --sandbox-mode CLI option. Restart without it to change workspace sandbox mode."
        }
        SandboxProjectChangeBlock::EnvOverride => {
            "Locked by CODELIA_SANDBOX_MODE environment variable."
        }
        SandboxProjectChangeBlock::SdkManaged => "Managed by the host environment.",
        SandboxProjectChangeBlock::WorkspaceUnavailable => "Workspace path is unavailable.",
        SandboxProjectChangeBlock::PolicyAclUnverified => {
            "Workspace sandbox changes cannot be verified on this platform."
        }
        SandboxProjectChangeBlock::PolicyStoreUnavailable => {
            "Personal policy store is unavailable."
        }
        SandboxProjectChangeBlock::PolicyStoreBusy => {
            "Personal policy store is busy. Try again shortly."
        }
        SandboxProjectChangeBlock::Unknown(_) => "Workspace sandbox mode is currently read-only.",
    }
}

fn set_error_message(reason: &SandboxSetErrorDataReason) -> &'static str {
    match reason {
        SandboxSetErrorDataReason::RuntimeBusy => {
            "Wait for the current run to finish before changing sandbox mode."
        }
        SandboxSetErrorDataReason::CliOverride => {
            "Sandbox mode is locked by --sandbox-mode CLI option."
        }
        SandboxSetErrorDataReason::EnvOverride => {
            "Sandbox mode is locked by CODELIA_SANDBOX_MODE environment variable."
        }
        SandboxSetErrorDataReason::SdkManaged => "Sandbox mode is managed by the host environment.",
        SandboxSetErrorDataReason::WorkspaceUnavailable => "Workspace path is unavailable.",
        SandboxSetErrorDataReason::PolicyAclUnverified => {
            "Workspace sandbox changes cannot be verified on this platform."
        }
        SandboxSetErrorDataReason::PolicyStoreUnavailable => {
            "Personal policy store is unavailable."
        }
        SandboxSetErrorDataReason::PolicyStoreBusy => {
            "Personal policy store is busy. Try again shortly."
        }
        SandboxSetErrorDataReason::PlatformUnavailable => {
            "The selected sandbox mode is unavailable on this platform."
        }
        SandboxSetErrorDataReason::AlreadyEffective => "Sandbox mode is already set to that mode.",
        SandboxSetErrorDataReason::Unknown(_) => "Could not update sandbox mode.",
    }
}

fn format_sandbox_status_line(sandbox: &SandboxGetResult) -> String {
    let effective = sandbox.effective.value.as_str();
    let source = sandbox.effective.source.as_str();
    let mut line = format!("Sandbox mode: {effective} (source: {source})");
    match &sandbox.applied {
        Some(applied) => {
            line.push_str(&format!(
                " · active {}: {}",
                applied.target.as_str(),
                applied.value.as_str()
            ));
        }
        None => {
            line.push_str(" · not yet applied (applies on next run)");
        }
    }
    line
}

fn push_full_access_note_if_needed(app: &mut AppState, effective_mode: &str) {
    if effective_mode == "full-access" {
        app.push_line(
            LogKind::Status,
            "OS isolation is off; operations run without confirmation (except explicit deny rules), so Auto approve settings have no effect.",
        );
    }
}

pub(crate) fn handle_sandbox_command_response(
    app: &mut AppState,
    action: SandboxCommandRpc,
    response: RpcResponse,
) {
    if let Some(error) = response.error {
        push_rpc_error(app, "/sandbox", &error);
        return;
    }
    let Some(result) = response.result else {
        app.push_line(
            LogKind::Error,
            "The runtime did not report a sandbox status.",
        );
        return;
    };
    let sandbox = match decode_result::<methods::SandboxGet>(result) {
        Ok(sandbox) => sandbox,
        Err(error) => {
            super::push_protocol_mismatch(app, &error);
            return;
        }
    };
    let effective_mode = sandbox.effective.value.as_str().to_owned();
    let status_line = format_sandbox_status_line(&sandbox);
    let project = sandbox.project.clone();
    let choices = sandbox.choices.clone();
    record_sandbox(app, sandbox);

    match action {
        SandboxCommandRpc::Status => {
            app.push_line(LogKind::Status, status_line);
            push_full_access_note_if_needed(app, &effective_mode);
            if let SandboxProjectChange::ReadOnly(readonly) = project {
                app.push_line(
                    LogKind::Status,
                    format!(
                        "Workspace changes: {}",
                        block_reason_message(&readonly.reason)
                    ),
                );
            }
        }
        SandboxCommandRpc::Pick => {
            if app.overlays.runtime_dialogs.is_any_open() || app.overlays.local_panel.is_some() {
                app.push_line(LogKind::Status, status_line);
                app.push_line(
                    LogKind::Status,
                    "Finish the current dialog, then run /sandbox again.",
                );
                return;
            }
            if let SandboxProjectChange::ReadOnly(readonly) = project {
                app.push_line(LogKind::Status, status_line);
                push_full_access_note_if_needed(app, &effective_mode);
                app.push_line(LogKind::Status, block_reason_message(&readonly.reason));
                return;
            }
            if choices.is_empty() {
                app.push_line(LogKind::Status, status_line);
                return;
            }
            let selected = choices
                .iter()
                .position(|choice| choice.id.as_str() == effective_mode)
                .unwrap_or(0);
            let mut items = Vec::with_capacity(choices.len());
            let mut unavailable = Vec::with_capacity(choices.len());
            for choice in choices {
                let id = choice.id.as_str().to_owned();
                let is_current = id == effective_mode;
                let is_unavailable = choice.unavailable_reason.is_some();
                let mut label = choice.label;
                if is_current {
                    label.push_str(" (current)");
                }
                if is_unavailable {
                    label.push_str(" (unavailable)");
                }
                items.push(PickDialogItem {
                    id,
                    label,
                    detail: Some(choice.description),
                });
                unavailable.push(is_unavailable);
            }
            let message = format!(
                "{status_line}\nSandbox controls OS isolation. In full-access, operations run without confirmation (except explicit deny rules) and Auto approve settings have no effect."
            );
            app.overlays.local_panel = Some(LocalPanel::SandboxPicker(SandboxPickerState {
                title: "Select a sandbox mode (workspace)".to_owned(),
                message: Some(message),
                items,
                unavailable,
                selected,
                current_mode: effective_mode,
            }));
        }
    }
}

pub(crate) fn select_sandbox_picker(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    picker: SandboxPickerState,
) {
    let Some(item) = picker.items.get(picker.selected) else {
        return;
    };
    if picker
        .unavailable
        .get(picker.selected)
        .copied()
        .unwrap_or(false)
    {
        let label = item
            .label
            .strip_suffix(" (unavailable)")
            .unwrap_or(&item.label);
        app.push_line(
            LogKind::Status,
            format!("{label} is unavailable on this platform."),
        );
        return;
    }
    if item.id == picker.current_mode {
        app.push_line(
            LogKind::Status,
            format!("Sandbox mode is already {}.", picker.current_mode),
        );
        return;
    }
    if app.runtime_info.active_run_id.is_some() {
        app.push_line(
            LogKind::Status,
            "Wait for the current run to finish before changing sandbox mode.",
        );
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::SandboxSet) {
        app.push_line(
            LogKind::Status,
            "Wait for the current sandbox request to finish.",
        );
        return;
    }
    match send_sandbox_set(tx, SandboxMode::from(item.id.clone())) {
        Ok(id) => {
            app.rpc_pending.insert(id, PendingRpc::SandboxSet);
        }
        Err(error) => app.push_error_report("send sandbox.set request", error),
    }
}

pub(crate) fn handle_sandbox_set_response(app: &mut AppState, response: RpcResponse) {
    if let Some(error) = response.error {
        if let Some(data) = error
            .get("data")
            .and_then(|raw| serde_json::from_value::<SandboxSetErrorData>(raw.clone()).ok())
        {
            let kind = if matches!(data.reason, SandboxSetErrorDataReason::AlreadyEffective) {
                LogKind::Status
            } else {
                LogKind::Error
            };
            app.push_line(kind, set_error_message(&data.reason));
            return;
        }
        push_rpc_error(app, "/sandbox", &error);
        return;
    }
    let Some(result) = response.result else {
        app.push_line(
            LogKind::Error,
            "The runtime did not report an updated sandbox status.",
        );
        return;
    };
    let sandbox = match decode_result::<methods::SandboxSet>(result) {
        Ok(sandbox) => sandbox,
        Err(error) => {
            super::push_protocol_mismatch(app, &error);
            return;
        }
    };
    let mode = sandbox.effective.value.as_str().to_owned();
    record_sandbox(app, sandbox);
    app.push_line(
        LogKind::Status,
        format!("Sandbox mode set to {mode} (workspace)."),
    );
    if mode == "full-access" {
        app.push_line(
            LogKind::Status,
            "OS isolation is off for the next run; operations run without confirmation (except explicit deny rules), so Auto approve settings have no effect.",
        );
    }
}

pub(crate) fn request_remote_sandbox(app: &mut AppState, tx: &mut dyn RuntimeTx) {
    if app.remote.is_some()
        && app.runtime_ready()
        && app.runtime_info.supports_sandbox_mode_management
    {
        match send_sandbox_get(tx) {
            Ok(id) => {
                app.rpc_pending.insert(id, PendingRpc::SandboxGet);
            }
            Err(reason) => app.push_line(LogKind::Status, reason),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::runtime::MockRuntimeTx;
    use serde_json::json;

    fn sample_sandbox_result(mode: &str, writable: bool) -> serde_json::Value {
        let project = if writable {
            json!({ "writable": true })
        } else {
            json!({ "writable": false, "reason": "cli_override" })
        };
        json!({
            "effective": { "value": mode, "source": "project" },
            "applied": null,
            "project": project,
            "choices": [
                { "id": "readonly", "label": "Read only", "description": "Read files only." },
                { "id": "workspace-write", "label": "Workspace write", "description": "Write workspace." },
                { "id": "full-access", "label": "Full access", "description": "Login user access." }
            ]
        })
    }

    #[test]
    fn sandbox_pick_opens_local_panel_and_selects_new_mode() {
        let mut app = AppState::default();
        handle_sandbox_command_response(
            &mut app,
            SandboxCommandRpc::Pick,
            RpcResponse {
                id: "1".into(),
                result: Some(sample_sandbox_result("workspace-write", true)),
                error: None,
            },
        );
        assert_eq!(
            app.runtime_info.sandbox_mode.as_deref(),
            Some("workspace-write")
        );
        let Some(LocalPanel::SandboxPicker(mut picker)) = app.overlays.local_panel.take() else {
            panic!("expected sandbox picker");
        };
        assert_eq!(picker.selected, 1);
        assert!(picker.items[1].label.contains("(current)"));
        picker.selected = 2;

        let mut tx = MockRuntimeTx::default();
        select_sandbox_picker(&mut app, &mut tx, picker);
        assert!(app.rpc_pending.has_slot(PendingRpcSlot::SandboxSet));
        assert_eq!(tx.sent.len(), 1);
        let payload = &tx.sent[0];
        assert_eq!(payload["method"], "sandbox.set");
        assert_eq!(payload["params"]["scope"], "project");
        assert_eq!(payload["params"]["mode"], "full-access");
    }

    #[test]
    fn sandbox_pick_reports_lock_reason_when_readonly() {
        let mut app = AppState::default();
        handle_sandbox_command_response(
            &mut app,
            SandboxCommandRpc::Pick,
            RpcResponse {
                id: "1".into(),
                result: Some(sample_sandbox_result("workspace-write", false)),
                error: None,
            },
        );
        assert!(app.overlays.local_panel.is_none());
        assert!(app
            .log
            .iter()
            .any(|line| line.plain_text().contains("Locked by --sandbox-mode")));
    }

    #[test]
    fn sandbox_set_updates_mode_and_warns_for_full_access() {
        let mut app = AppState::default();
        handle_sandbox_set_response(
            &mut app,
            RpcResponse {
                id: "2".into(),
                result: Some(sample_sandbox_result("full-access", true)),
                error: None,
            },
        );
        assert_eq!(
            app.runtime_info.sandbox_mode.as_deref(),
            Some("full-access")
        );
        assert!(app.log.iter().any(|line| line
            .plain_text()
            .contains("Sandbox mode set to full-access")));
        assert!(app.log.iter().any(|line| line
            .plain_text()
            .contains("Auto approve settings have no effect")));
    }

    #[test]
    fn sandbox_set_error_renders_structured_reason() {
        let mut app = AppState::default();
        handle_sandbox_set_response(
            &mut app,
            RpcResponse {
                id: "2".into(),
                result: None,
                error: Some(json!({
                    "code": -32602,
                    "message": "rejected",
                    "data": { "reason": "cli_override" }
                })),
            },
        );
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("locked by --sandbox-mode"));
    }

    #[test]
    fn sandbox_pick_does_not_clobber_existing_local_panel() {
        let mut app = AppState::default();
        app.overlays.local_panel = Some(LocalPanel::UpdatePicker(
            crate::app::self_update::startup_picker(),
        ));
        handle_sandbox_command_response(
            &mut app,
            SandboxCommandRpc::Pick,
            RpcResponse {
                id: "1".into(),
                result: Some(sample_sandbox_result("workspace-write", true)),
                error: None,
            },
        );
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::UpdatePicker(_))
        ));
        assert!(app
            .log
            .iter()
            .any(|line| line.plain_text().contains("Finish the current dialog")));
    }

    #[test]
    fn sandbox_status_reports_applied_and_unapplied_states() {
        let mut app = AppState::default();
        handle_sandbox_command_response(
            &mut app,
            SandboxCommandRpc::Status,
            RpcResponse {
                id: "1".into(),
                result: Some(sample_sandbox_result("workspace-write", true)),
                error: None,
            },
        );
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("not yet applied"));

        let mut applied = sample_sandbox_result("workspace-write", true);
        applied["applied"] = json!({ "value": "workspace-write", "target": "run" });
        handle_sandbox_command_response(
            &mut app,
            SandboxCommandRpc::Status,
            RpcResponse {
                id: "2".into(),
                result: Some(applied),
                error: None,
            },
        );
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("active run: workspace-write"));
    }

    #[test]
    fn unavailable_sandbox_choice_keeps_picker_open() {
        use crate::app::handlers::panels::handle_sandbox_picker_key;
        use crossterm::event::KeyCode;

        let mut app = AppState::default();
        app.overlays.local_panel = Some(LocalPanel::SandboxPicker(SandboxPickerState {
            title: "Select a sandbox mode (workspace)".into(),
            message: None,
            items: vec![PickDialogItem {
                id: "full-access".into(),
                label: "Full access (unavailable)".into(),
                detail: None,
            }],
            unavailable: vec![true],
            selected: 0,
            current_mode: "workspace-write".into(),
        }));
        let mut tx = MockRuntimeTx::default();
        handle_sandbox_picker_key(&mut app, KeyCode::Enter, &mut tx);
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::SandboxPicker(_))
        ));
        assert!(tx.sent.is_empty());
        assert_eq!(
            app.log.last().unwrap().plain_text(),
            "Full access is unavailable on this platform."
        );
    }

    #[test]
    fn delayed_context_response_does_not_clobber_sandbox_picker() {
        use super::super::context_inspect::handle_context_inspect_response;

        let mut app = AppState::default();
        app.overlays.local_panel = Some(LocalPanel::SandboxPicker(SandboxPickerState {
            title: "Select a sandbox mode (workspace)".into(),
            message: None,
            items: vec![],
            unavailable: vec![],
            selected: 0,
            current_mode: "workspace-write".into(),
        }));
        handle_context_inspect_response(
            &mut app,
            RpcResponse {
                id: "ctx".into(),
                result: Some(json!({
                    "runtime_working_dir": "/tmp/ws",
                    "runtime_sandbox_root": "/tmp/ws"
                })),
                error: None,
            },
        );
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::SandboxPicker(_))
        ));
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("Finish the current dialog"));
    }

    #[test]
    fn sandbox_pick_in_readonly_full_access_still_notes_auto_approve_has_no_effect() {
        let mut app = AppState::default();
        handle_sandbox_command_response(
            &mut app,
            SandboxCommandRpc::Pick,
            RpcResponse {
                id: "1".into(),
                result: Some(sample_sandbox_result("full-access", false)),
                error: None,
            },
        );
        assert!(app.overlays.local_panel.is_none());
        assert!(app.log.iter().any(|line| line
            .plain_text()
            .contains("Auto approve settings have no effect")));
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("--sandbox-mode"));
    }
}
