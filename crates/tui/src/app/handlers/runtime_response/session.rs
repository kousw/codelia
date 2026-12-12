use super::formatters::push_rpc_error;
use super::panel_builders::build_session_list_panel;
use crate::app::runtime::{send_model_list, RpcResponse, RuntimeTx};
use crate::app::state::LogKind;
use crate::app::{
    AppState, LocalPanel, ModelListMode, ModelSetScope, PendingRpc, PendingRpcSlot,
    SessionListPanelState,
};
use crate::protocol::{
    decode_result, methods, rpc_error_code, SessionListResult, SessionListScope,
};
use serde_json::Value;

pub(super) fn handle_session_list_response(
    app: &mut AppState,
    response: RpcResponse,
    scope: SessionListScope,
) {
    if let Some(error) = response.error {
        push_rpc_error(app, "session.list", &error);
        return;
    }
    if let Some(result) = response.result {
        match decode_result::<methods::SessionList>(result) {
            Ok(result) => apply_session_list_result(app, &result, scope),
            Err(error) => super::push_protocol_mismatch(app, &error),
        }
    }
}

pub(super) fn handle_session_open_response(
    app: &mut AppState,
    response: RpcResponse,
    tx: &mut dyn RuntimeTx,
) {
    if let Some(error) = response.error {
        if error.get("code").and_then(Value::as_i64) == Some(rpc_error_code::SESSION_NOT_FOUND) {
            crate::app::handlers::command::recovery::session_open_missing(app);
            return;
        }
        // Older runtimes bind on the first run.start instead; nothing to report.
        if error.get("code").and_then(Value::as_i64) != Some(rpc_error_code::METHOD_NOT_FOUND) {
            push_rpc_error(app, "session.open", &error);
        }
        return;
    }
    if let Some(result) = response.result {
        match decode_result::<methods::SessionOpen>(result) {
            Ok(opened) => {
                app.bind_remote_session(Some(opened.session_id));
                app.reset_for_session_change();
            }
            Err(error) => {
                super::push_protocol_mismatch(app, &error);
                return;
            }
        }
    }
    // The opened session may carry its own model; refresh the status line,
    // unless the user already has a model list or picker on the way.
    if matches!(
        app.rpc_pending.slot_entry(PendingRpcSlot::ModelList),
        Some((_, PendingRpc::ModelList { mode, .. })) if *mode != ModelListMode::Silent
    ) {
        return;
    }
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::ModelList {
            mode: ModelListMode::Silent,
            scope: ModelSetScope::Config,
        },
        |tx, id| send_model_list(tx, id, None, false),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(super) fn handle_session_update_response(app: &mut AppState, response: RpcResponse) {
    if let Some(error) = response.error {
        push_rpc_error(app, "session.update", &error);
        return;
    }
    let Some(result) = response.result else {
        return;
    };
    let session = match decode_result::<methods::SessionUpdate>(result) {
        Ok(result) => result.session,
        Err(error) => {
            super::push_protocol_mismatch(app, &error);
            return;
        }
    };
    {
        let pinned = session.pinned.unwrap_or(false);
        let archived = session.archived_at.is_some();
        let id = session.session_id.as_str();
        app.push_line(
            LogKind::Status,
            format!(
                "Session {id}: {} / {}. Resume data retained.",
                if pinned { "pinned" } else { "unpinned" },
                if archived { "archived" } else { "active" }
            ),
        );
        if archived && !pinned {
            app.push_line(
                LogKind::Status,
                "Unpinned run history is eligible for diagnostic removal and compression; original messages and active writers are protected.",
            );
        }
        if matches!(app.overlays.local_panel, Some(LocalPanel::SessionList(_))) {
            app.overlays.local_panel = None;
        }
    }
}

pub(super) fn handle_session_history_response(app: &mut AppState, response: RpcResponse) {
    app.pending_history_progress.clear();
    app.progress_component_lines
        .retain(|key, _| !key.starts_with("history:"));
    if let Some(error) = response.error {
        push_rpc_error(app, "session.history", &error);
        return;
    }
    if let Some(result) = response.result {
        let result = match decode_result::<methods::SessionHistory>(result) {
            Ok(result) => result,
            Err(error) => {
                super::push_protocol_mismatch(app, &error);
                return;
            }
        };
        // A failed session.open can be followed by an empty history reply.
        // Do not announce a successful restore of the missing conversation.
        if app.needs_session_choice() && app.runtime_info.session_id.is_none() {
            return;
        }
        let runs = result.runs;
        let events = result.events_sent;
        let suffix = if result.truncated.unwrap_or(false) {
            " (truncated)"
        } else {
            ""
        };
        app.push_line(
            LogKind::Status,
            format!("History restored: {events} events from {runs} runs{suffix}"),
        );
        if let Some(resume_diff) = result.resume_diff.as_deref() {
            for line in resume_diff.lines() {
                app.push_line(LogKind::Status, line.to_string());
            }
        }
        app.push_line(LogKind::Space, "");
    }
}

fn apply_session_list_result(
    app: &mut AppState,
    result: &SessionListResult,
    scope: SessionListScope,
) {
    let current_workspace_root = result.current_workspace_root.clone();
    let sessions = &result.sessions;
    if sessions.is_empty() {
        let scope_label = SessionListPanelState::scope_label(&scope);
        app.push_line(
            LogKind::Status,
            format!("No saved sessions found ({scope_label}). Press A to switch scope."),
        );
        app.push_line(LogKind::Space, "");
    }
    app.overlays.local_panel = Some(LocalPanel::SessionList(build_session_list_panel(
        sessions,
        scope,
        current_workspace_root.as_deref(),
    )));
}

#[cfg(test)]
mod tests {
    use super::{handle_session_open_response, PendingRpc, PendingRpcSlot};
    use crate::app::runtime::{MockRuntimeTx, RpcResponse};
    use crate::app::{AppState, ModelListMode, ModelSetScope};
    use serde_json::json;

    fn run_open_response(app: &mut AppState, response: RpcResponse) -> Vec<serde_json::Value> {
        let mut tx = MockRuntimeTx::with_id_prefix("id-");
        handle_session_open_response(app, response, &mut tx);
        tx.sent
    }

    fn response(
        result: Option<serde_json::Value>,
        error: Option<serde_json::Value>,
    ) -> RpcResponse {
        RpcResponse {
            id: "open".to_string(),
            result,
            error,
        }
    }

    #[test]
    fn session_open_success_refreshes_the_model_silently() {
        let mut app = AppState::default();
        let output = run_open_response(&mut app, response(Some(json!({"session_id": "s1"})), None));
        assert_eq!(output.len(), 1);
        assert_eq!(output[0]["method"], "model.list");
        assert_eq!(
            app.rpc_pending.slot_id(PendingRpcSlot::ModelList),
            Some("id-1")
        );
        assert!(matches!(
            app.rpc_pending.slot_entry(PendingRpcSlot::ModelList),
            Some((
                _,
                PendingRpc::ModelList {
                    mode: ModelListMode::Silent,
                    ..
                }
            ))
        ));
        assert!(app.log.is_empty());
    }

    #[test]
    fn session_open_success_keeps_a_pending_model_picker() {
        let mut app = AppState::default();
        app.rpc_pending.insert(
            "picker".into(),
            PendingRpc::ModelList {
                mode: ModelListMode::Picker,
                scope: ModelSetScope::Config,
            },
        );
        let output = run_open_response(&mut app, response(Some(json!({"session_id": "s1"})), None));
        assert!(output.is_empty(), "{output:?}");
        assert_eq!(
            app.rpc_pending.slot_id(PendingRpcSlot::ModelList),
            Some("picker")
        );
        assert!(matches!(
            app.rpc_pending.slot_entry(PendingRpcSlot::ModelList),
            Some((
                _,
                PendingRpc::ModelList {
                    mode: ModelListMode::Picker,
                    ..
                }
            ))
        ));
    }

    #[test]
    fn session_open_ignores_older_runtimes_without_the_method() {
        let mut app = AppState::default();
        let output = run_open_response(
            &mut app,
            response(
                None,
                Some(json!({"code": -32601, "message": "method not found"})),
            ),
        );
        assert!(output.is_empty(), "{output:?}");
        assert!(app.log.is_empty());
    }

    #[test]
    fn missing_session_open_blocks_implicit_fallback_and_keeps_the_draft() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.bind_remote_session(Some("previous".into()));
        app.runtime_info.session_id = Some("gone".into());
        app.input.set_from("未送信");
        app.rpc_pending
            .insert("open".into(), PendingRpc::SessionOpen);
        crate::app::handlers::handle_enter(&mut app, &mut tx, &mut vec![]);
        assert!(tx.sent.is_empty());
        assert_eq!(app.input.current(), "未送信");
        app.rpc_pending.remove_slot(PendingRpcSlot::SessionOpen);
        let output = run_open_response(
            &mut app,
            response(
                None,
                Some(json!({"code": -32004, "message": "session not found"})),
            ),
        );
        assert!(output.is_empty());
        assert!(app.runtime_info.session_id.is_none());
        assert!(app.needs_session_choice());
        let before_history = app.log.len();
        super::handle_session_history_response(
            &mut app,
            response(Some(json!({"runs": 0, "events_sent": 0})), None),
        );
        assert_eq!(app.log.len(), before_history);
        crate::app::handlers::handle_enter(&mut app, &mut tx, &mut vec![]);
        assert!(tx.sent.is_empty());
        assert_eq!(app.input.current(), "未送信");
        assert!(app.recovered_drafts.is_empty());
        assert!(app.pending_prompt_queue.is_empty());
        app.runtime_info.session_id = Some("valid".into());
        run_open_response(
            &mut app,
            response(Some(json!({"session_id": "valid"})), None),
        );
        crate::app::handlers::handle_enter(&mut app, &mut tx, &mut vec![]);
        assert_eq!(tx.sent.len(), 1);
        assert_eq!(tx.sent[0]["params"]["session_id"], "valid");
    }

    #[test]
    fn session_open_reports_other_errors() {
        let mut app = AppState::default();
        let output = run_open_response(
            &mut app,
            response(
                None,
                Some(json!({"code": -32001, "message": "runtime busy"})),
            ),
        );
        assert!(output.is_empty(), "{output:?}");
        assert!(app
            .log
            .iter()
            .any(|line| line.plain_text().contains("session.open error")));
    }

    #[test]
    fn session_open_resets_tps_context_left_and_pending_telemetry() {
        let mut app = AppState::default();
        app.runtime_info.last_llm_tps = Some(42.5);
        app.context_left_percent = Some(77);
        app.rpc_pending
            .insert("old-telemetry".into(), PendingRpc::TelemetryGet);

        let _ = run_open_response(&mut app, response(Some(json!({"session_id": "s-2"})), None));
        assert_eq!(app.runtime_info.last_llm_tps, None);
        assert_eq!(app.context_left_percent, None);
        assert!(!app.rpc_pending.has_slot(PendingRpcSlot::TelemetryGet));
    }
}

#[cfg(test)]
mod scope_tests {
    use crate::app::handlers::{
        handle_enter, panels::handle_session_list_panel_key, runtime_response::apply_runtime_msg,
    };
    use crate::app::runtime::{parse_runtime_output, MockRuntimeTx};
    use crate::app::{AppState, LocalPanel};
    use crate::entry::{bootstrap::apply_resume_startup, cli::ResumeMode};
    use crate::protocol::SessionListScope;
    use crossterm::event::KeyCode;
    use serde_json::json;

    fn apply_list_response(app: &mut AppState, tx: &mut MockRuntimeTx, expected: SessionListScope) {
        let request = tx.sent.last().unwrap();
        assert_eq!(request["method"], "session.list");
        assert_eq!(request["params"]["scope"], expected.as_str());
        assert_eq!(
            request["params"]["include_archived"],
            expected == SessionListScope::All
        );
        let response = json!({"jsonrpc":"2.0", "id": request["id"], "result": {
            "sessions": [{"session_id": "session-example", "updated_at": "2026-01-01T10:00:00Z", "workspace_root": "/worktrees/feature"}],
            "current_workspace_root": "/repo"
        }});
        assert!(apply_runtime_msg(
            app,
            parse_runtime_output(&response.to_string()),
            tx
        ));
        let Some(LocalPanel::SessionList(panel)) = &app.overlays.local_panel else {
            panic!("missing session list");
        };
        assert_eq!(panel.scope, expected);
        assert!(panel
            .title
            .contains(crate::app::SessionListPanelState::scope_label(&expected)));
        assert_eq!(
            panel.rows[0].contains("[feature]"),
            expected == SessionListScope::Repository
        );
    }

    #[test]
    fn resume_picker_default_and_scope_cycle_follow_runtime_capability() {
        use SessionListScope::{All, CurrentWorkspace, Repository};
        for (supported, cycle) in [
            (true, vec![Repository, All, CurrentWorkspace]),
            (false, vec![All, CurrentWorkspace]),
        ] {
            let mut app = AppState::default();
            let mut tx = MockRuntimeTx::default();
            apply_resume_startup(
                &mut app,
                &mut tx,
                ResumeMode::Picker(CurrentWorkspace),
                "init".into(),
            );
            let response = json!({"jsonrpc": "2.0", "id": "init", "result": {
                "protocol_version": "0", "server": {"name": "runtime", "version": "test"},
                "server_capabilities": if supported { json!({"supports_session_list_repository": true}) } else { json!({}) }
            }});
            assert!(apply_runtime_msg(
                &mut app,
                parse_runtime_output(&response.to_string()),
                &mut tx
            ));
            apply_list_response(&mut app, &mut tx, CurrentWorkspace);
            for (key, scope) in [KeyCode::Char('a'), KeyCode::Char('A'), KeyCode::Char('a')]
                .into_iter()
                .zip(cycle)
            {
                assert_eq!(
                    handle_session_list_panel_key(&mut app, key, &mut tx),
                    Some(true)
                );
                apply_list_response(&mut app, &mut tx, scope);
            }
        }
    }

    #[test]
    fn startup_requests_repository_picker_after_initialize_confirms_support() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        let mode = crate::entry::cli::parse_resume_mode_from_args(["--resume", "--worktrees"]);
        apply_resume_startup(&mut app, &mut tx, mode, "init".into());
        assert!(tx.sent.is_empty());
        let response = json!({"jsonrpc": "2.0", "id": "init", "result": {
            "protocol_version": "0", "server": {"name": "runtime", "version": "test"},
            "server_capabilities": {"supports_session_list_repository": true}
        }});
        assert!(apply_runtime_msg(
            &mut app,
            parse_runtime_output(&response.to_string()),
            &mut tx
        ));
        apply_list_response(&mut app, &mut tx, SessionListScope::Repository);
    }

    #[test]
    fn session_slash_lists_the_requested_scope() {
        use SessionListScope::{All, CurrentWorkspace, Repository};
        for (command, scope) in [
            ("/session", CurrentWorkspace),
            ("/session list", CurrentWorkspace),
            ("/session list --repo", Repository),
            ("/session list --worktrees", Repository),
            ("/session list --all", All),
        ] {
            let mut app = AppState::default();
            let mut tx = MockRuntimeTx::default();
            app.runtime_info.supports_session_list_repository = true;
            app.input.set_from(command);
            assert!(handle_enter(&mut app, &mut tx, &mut Vec::new()));
            apply_list_response(&mut app, &mut tx, scope);
        }
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.set_from("/session list --repo");
        assert!(handle_enter(&mut app, &mut tx, &mut Vec::new()));
        assert!(tx.sent.is_empty());
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("Repository session listing is unavailable"));
    }
}
