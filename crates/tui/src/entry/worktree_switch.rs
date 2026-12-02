use crate::app::handlers::runtime_response::apply_initialize_result;
use crate::app::runtime::host::{RuntimeHost, RuntimePromotion, WorktreeOpenTarget};
use crate::app::runtime::RpcResponse;
use crate::app::state::{worktree::WorktreeOpenState, LogKind};
use crate::app::AppState;
use crate::entry::bootstrap::request_initial_model_list;
use codelia_runtime_client::{sanitize_remote_display, ConnectionState, RuntimeTarget};

pub(super) fn poll(
    app: &mut AppState,
    runtime: &mut RuntimeHost,
    preflight: Option<RpcResponse>,
    initial_message_pending: bool,
) -> Option<RuntimePromotion> {
    let source_block = app
        .worktree_open
        .input_locked()
        .then(|| app.worktree_open_block(initial_message_pending))
        .flatten();
    if matches!(app.worktree_open, WorktreeOpenState::Requested { .. }) {
        let WorktreeOpenState::Requested {
            entry,
            primary_root,
        } = std::mem::take(&mut app.worktree_open)
        else {
            unreachable!();
        };
        let begin = || {
            let target = WorktreeOpenTarget::from_entry(
                &entry,
                primary_root.as_deref(),
                app.remote.is_some(),
            )?;
            runtime.begin(target)
        };
        match source_block.map_or_else(begin, Err) {
            Ok(()) => app.worktree_open = WorktreeOpenState::Opening,
            Err(reason) => {
                app.push_line(LogKind::Status, format!("Cannot open checkout. {reason}"))
            }
        }
        return None;
    }
    match runtime.poll_switch(preflight, source_block) {
        Some(Ok(promotion)) => Some(promotion),
        Some(Err(reason)) => {
            app.worktree_open = WorktreeOpenState::Idle;
            app.push_error_report("Could not open checkout", reason);
            None
        }
        None => None,
    }
}

pub(super) fn build_promoted_app(
    previous: &mut AppState,
    runtime: &mut RuntimeHost,
    promotion: &RuntimePromotion,
) -> AppState {
    let previous_root = previous.current_checkout.as_ref().map_or_else(
        || match &promotion.previous {
            RuntimeTarget::Local { cwd } => cwd.to_string_lossy().into_owned(),
            RuntimeTarget::Ssh(remote) => remote.cwd.clone(),
        },
        |checkout| checkout.root.clone(),
    );
    let mut next = previous.fresh_for_worktree();
    match &promotion.current {
        RuntimeTarget::Local { cwd } => next.active_checkout_root = cwd.clone(),
        RuntimeTarget::Ssh(target) => {
            let mut remote = crate::app::RemoteConnection::new(target.clone());
            remote.state = ConnectionState::Connected {
                generation: promotion.generation,
            };
            remote.workspace_root = Some(promotion.worktrees.current_workspace_root.clone());
            next.remote = Some(remote);
        }
    }
    next.update_checkout(&promotion.worktrees, Some(&promotion.target.branch));
    let label = next
        .current_checkout
        .as_ref()
        .expect("verified checkout")
        .label();
    let display_checkout = |label: &str| {
        if next.remote.is_some() {
            sanitize_remote_display(label)
        } else {
            label.replace(char::is_control, " ")
        }
    };
    next.push_line(
        LogKind::Status,
        format!(
            "── Opened {} · previous session remains in {} · /worktree to return ──",
            display_checkout(&label),
            display_checkout(&previous_root)
        ),
    );
    if promotion.target.active {
        next.push_line(
            LogKind::Status,
            "Another session is also using this checkout.",
        );
    }
    let preview_policy = next.image_preview.policy.clone();
    apply_initialize_result(&mut next, &promotion.initialize);
    next.image_preview.policy = preview_policy;
    let (_, tx) = runtime.active_parts();
    crate::app::handlers::runtime_response::sandbox::request_remote_sandbox(&mut next, tx);
    request_initial_model_list(&mut next, tx);
    next
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::app::handlers::runtime_response::apply_runtime_msg;
    use crate::app::runtime::{host::tests::Fixture, parse_runtime_output, MockRuntimeTx};
    use crate::app::state::WorktreeListPanelState;
    use crate::app::LocalPanel;
    use crate::event_loop::input::handle_non_main_key;
    use crossterm::event::{KeyCode, KeyModifiers};
    use serde_json::json;

    #[test]
    fn goal_ready_while_the_worktree_picker_is_open_blocks_open() {
        let fixture = Fixture::new();
        let mut runtime = fixture.host("ok");
        let source_pid = runtime.child_pid();
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.runtime_info.session_id = Some("source-session".into());
        app.goal.supported = true;
        app.overlays.local_panel = Some(LocalPanel::WorktreeList(WorktreeListPanelState {
            worktrees: vec![fixture.entry()],
            primary_root: Some(fixture.root.to_str().unwrap().into()),
            selected: 0,
        }));
        let pick = |app: &mut AppState, tx: &mut MockRuntimeTx| {
            assert_eq!(
                handle_non_main_key(app, KeyCode::Enter, KeyModifiers::NONE, tx, &mut Vec::new()),
                Some(true)
            );
        };
        pick(&mut app, &mut tx);
        assert!(matches!(
            app.overlays.local_panel,
            Some(LocalPanel::WorktreeActionPicker(_))
        ));
        let snapshot = json!({
            "session_id":"source-session", "can_continue":true,
            "goal":{
                "session_id":"source-session", "goal_id":"goal", "revision":1,
                "objective":"Finish work", "status":"active", "token_budget":null,
                "tokens_used":0, "usage_known":true, "activation_id":"activation",
                "automatic_runs":0, "created_at":"2026-01-01", "updated_at":"2026-01-01"
            }
        });
        let offer = json!({
            "session_id":"source-session", "goal_id":"goal", "revision":1,
            "continuation_id":"continuation"
        });
        for (method, params) in [("goal.updated", snapshot), ("goal.ready", offer)] {
            let line = json!({"jsonrpc":"2.0", "method":method, "params":params});
            assert!(apply_runtime_msg(
                &mut app,
                parse_runtime_output(&line.to_string()),
                &mut tx
            ));
        }
        assert!(!app.goal.is_continuing());
        assert!(tx.sent.is_empty());

        pick(&mut app, &mut tx);
        assert!(app.worktree_open.input_locked());
        assert!(poll(&mut app, &mut runtime, None, false).is_none());
        assert!(!app.worktree_open.input_locked());
        assert!(app
            .log
            .last()
            .unwrap()
            .plain_text()
            .contains("goal operation"));
        assert!(runtime.preflight_id().is_none());
        assert_eq!(runtime.child_pid(), source_pid);
        runtime.shutdown().unwrap();
    }
}
