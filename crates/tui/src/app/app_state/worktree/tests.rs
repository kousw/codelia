use super::*;
use crate::app::state::worktree::{WorktreeOpenAvailability, WorktreeOpenState};
use crate::app::state::{LocalPanel, LogKind, PromptDialogState, PromptSlot};
use crate::app::{PendingPromptRun, PendingRpc};
use serde_json::json;
use std::time::Instant;

#[test]
fn worktree_guard_blocks_busy_work_and_restores_availability_afterward() {
    let mut app = AppState::default();
    assert!(app.worktree_open_block(false).is_none());
    assert!(app
        .worktree_open_block(true)
        .unwrap()
        .contains("queued prompts"));

    app.update_run_status("running".into());
    assert!(app
        .worktree_open_block(false)
        .unwrap()
        .contains("current run"));
    app.update_run_status("completed".into());
    app.active_compaction_component_by_scope
        .insert("session".into(), "compaction".into());
    assert!(app
        .worktree_open_block(false)
        .unwrap()
        .contains("compaction"));
    app.active_compaction_component_by_scope.clear();

    app.overlays.runtime_dialogs.prompt = Some(PromptSlot {
        state: PromptDialogState {
            id: "prompt".into(),
            title: "title".into(),
            message: "message".into(),
            multiline: false,
            secret: true,
        },
        input: Default::default(),
    });
    assert!(app
        .worktree_open_block(false)
        .unwrap()
        .contains("pending dialog"));
    app.overlays.runtime_dialogs.prompt = None;

    app.rpc_pending
        .insert("list".into(), PendingRpc::WorktreeList);
    assert!(app
        .worktree_open_block(false)
        .unwrap()
        .contains("worktree request"));
    app.rpc_pending.take("list");
    app.rpc_pending.insert("run".into(), PendingRpc::RunStart);
    assert!(app
        .worktree_open_block(false)
        .unwrap()
        .contains("current run"));
    app.rpc_pending.take("run");

    app.pending_prompt_queue.push_back(PendingPromptRun {
        seq: 1,
        queue_id: "queue".into(),
        queued_at: Instant::now(),
        preview: "message".into(),
        user_text: "message".into(),
        display_text: "message".into(),
        image_descriptions: vec![],
        input_payload: json!({"type":"text","text":"message"}),
        attachment_count: 0,
        files: Default::default(),
        shell_result_count: 0,
        dispatch_attempts: 0,
    });
    assert!(app
        .worktree_open_block(false)
        .unwrap()
        .contains("queued prompts"));
    app.pending_prompt_queue.clear();
    app.worktree_open_availability = WorktreeOpenAvailability::Disabled("fixed root");
    assert_eq!(app.worktree_open_block(false), Some("fixed root"));
    app.worktree_open_availability = WorktreeOpenAvailability::Available;
    assert!(app.worktree_open_block(false).is_none());
}

#[test]
fn fresh_workspace_preserves_shell_settings_and_resets_runtime_state() {
    use crate::app::self_update::LauncherPaths;
    use crate::app::startup_confirmations::StartupConfirmations;
    let mut app = AppState {
        terminal_uses_alternate_screen: true,
        mouse_capture_enabled: true,
        indicator: crate::app::state::ui::indicator::Indicator::default()
            .parse("Orbit ocean live".split_whitespace())
            .unwrap(),
        run_motion_enabled: false,
        cli_color_scheme_override: true,
        cli_image_protocol_override: true,
        update_control_launcher: Some(LauncherPaths {
            node: "/fixture/node".into(),
            runtime_args: Vec::new(),
            entry: Some("/fixture/entry.js".into()),
        }),
        startup_confirmations: StartupConfirmations::from_list(&["update-mode".to_owned()]),
        enable_debug_print: true,
        debug_perf_enabled: true,
        diagnostics_transcript_enabled: true,
        worktree_open_availability: WorktreeOpenAvailability::Disabled("fixture"),
        worktree_open: WorktreeOpenState::Opening,
        ..AppState::default()
    };
    app.image_preview.policy.kitty_id = Some(11);
    app.image_preview.mode = Some(crate::app::image_preview::PreviewMode::Small);
    app.runtime_info.session_id = Some("original-session".into());
    app.runtime_info.current_model = Some("original-model".into());
    app.runtime_info.active_run_id = Some("original-run".into());
    app.overlays.local_panel = Some(LocalPanel::WorktreeList(Default::default()));
    app.rpc_pending.insert("1".into(), PendingRpc::TaskList);
    app.push_line(LogKind::Status, "old transcript");
    app.input.insert_str("old draft");
    let next = app.fresh_for_worktree();

    assert!(next.terminal_uses_alternate_screen);
    assert!(next.mouse_capture_enabled);
    assert_eq!(next.indicator, app.indicator);
    assert!(!next.run_motion_enabled);
    assert!(next.cli_color_scheme_override);
    assert!(next.cli_image_protocol_override);
    assert!(next.update_control_launcher.is_some());
    assert!(next.startup_confirmations.is_pending());
    assert!(
        next.enable_debug_print && next.debug_perf_enabled && next.diagnostics_transcript_enabled
    );
    assert_eq!(
        next.worktree_open_availability,
        WorktreeOpenAvailability::Disabled("fixture")
    );
    assert_eq!(next.image_preview.policy.kitty_id, Some(11));
    assert!(!next.image_preview.is_open());
    assert!(next.runtime_info.session_id.is_none());
    assert!(next.runtime_info.current_model.is_none());
    assert!(next.runtime_info.active_run_id.is_none());
    assert!(next.overlays.local_panel.is_none());
    assert!(!next.rpc_pending.has_slot(PendingRpcSlot::TaskList));
    assert!(!next.worktree_open.input_locked());
    assert!(next.log.is_empty());
    assert!(next.input.current().is_empty());
}

#[test]
fn inline_workspace_keeps_native_scrollback_anchor_and_separates_transcripts() {
    let mut old = AppState::default();
    old.push_line(LogKind::Status, "old transcript");
    old.render_state.committed.line = 1;
    let mut next = old.fresh_for_worktree();
    next.push_line(LogKind::Status, "checkout separator");
    next.retain_inline_transcript(&mut old);

    assert_eq!(next.render_state.committed.line, 1);
    assert_eq!(next.log[0].plain_text(), "old transcript");
    assert_eq!(next.log[1].plain_text(), "checkout separator");
    assert!(next.log_changed);
}
