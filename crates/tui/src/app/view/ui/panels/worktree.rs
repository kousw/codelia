use crate::app::state::worktree::WorktreeOpenAvailability;
use crate::app::state::{worktree_branch_label, WorktreeActionPickerState, WorktreeListPanelState};
use crate::protocol::WorktreeEntry;
use codelia_runtime_client::sanitize_remote_display;

use super::types::PanelView;

pub(super) fn list_view(panel: &WorktreeListPanelState) -> PanelView {
    let mut lines = Vec::with_capacity(panel.worktrees.len() + 2);
    lines.extend(panel.worktrees.iter().map(row));
    lines.push("+ New worktree".into());
    lines.push("Prune stale worktrees".into());
    PanelView {
        title: Some("Worktrees".into()),
        lines,
        header_index: None,
        selected: Some(panel.selected),
        wrap_lines: true,
        tail_pinned_from: None,
    }
}

fn row(worktree: &WorktreeEntry) -> String {
    let dir = worktree
        .path
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .unwrap_or(&worktree.path);
    let branch = sanitize_remote_display(&worktree_branch_label(worktree));
    let dir = sanitize_remote_display(dir);
    let mut row = format!("{branch} | {dir}");
    for (active, badge) in [
        (worktree.is_main, " [main]"),
        (worktree.is_current, " [current]"),
        (worktree.managed, " [managed]"),
        (worktree.active, " [active]"),
        (worktree.locked, " [locked]"),
        (worktree.dirty == Some(true), " [dirty]"),
        (worktree.prunable, " [prunable]"),
    ] {
        if active {
            row.push_str(badge);
        }
    }
    row
}

pub(super) fn action_view(
    picker: &WorktreeActionPickerState,
    availability: WorktreeOpenAvailability,
) -> PanelView {
    if picker.confirm_force_remove {
        let worktree = &picker.worktree;
        let active = match (worktree.active, worktree.pid) {
            (true, Some(pid)) => format!("yes (PID {pid})"),
            (true, None) => "yes".into(),
            (false, _) => "no".into(),
        };
        let dirty = match worktree.dirty {
            Some(true) => "yes",
            Some(false) => "no",
            None => "unknown",
        };
        return PanelView {
            title: Some("Confirm force removal".into()),
            lines: vec![
                format!("Path: {}", sanitize_remote_display(&worktree.path)),
                format!("Active: {active} · Dirty: {dirty}"),
                "Local changes will be discarded. Y remove · Esc cancel".into(),
            ],
            header_index: None,
            selected: None,
            wrap_lines: true,
            tail_pinned_from: None,
        };
    }
    let removal_block = picker.removal_block();
    let mut lines = Vec::with_capacity(4);
    if let Some(reason) = removal_block {
        lines.push(format!("Removal unavailable. {reason}"));
    }
    let open = if let Some(reason) = availability.target_block(&picker.worktree) {
        format!("Open (unavailable) · {reason}")
    } else if picker.worktree.active {
        "Open · another process is active here".into()
    } else {
        "Open".into()
    };
    lines.extend([open, "Inspect".into()]);
    if removal_block.is_none() {
        lines.extend([
            "Remove".into(),
            "Force remove (discard local changes)".into(),
        ]);
    }
    let header_index = removal_block.map(|_| 0);
    let selected = picker.selected + usize::from(header_index.is_some());
    PanelView {
        title: Some(format!(
            "Worktree {}",
            sanitize_remote_display(&picker.worktree.path)
        )),
        lines,
        header_index,
        selected: Some(selected),
        wrap_lines: true,
        tail_pinned_from: None,
    }
}

pub(super) fn name_prompt_view() -> PanelView {
    PanelView {
        title: Some("New worktree".into()),
        lines: vec!["Name (optional) · Enter create · Esc back".into()],
        header_index: Some(0),
        selected: None,
        wrap_lines: true,
        tail_pinned_from: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::view::ui::panels::render::build_panel_render;
    use serde_json::json;

    fn worktree() -> WorktreeEntry {
        serde_json::from_value(json!({
            "path": "D:\\managed\\feature",
            "head_sha": null, "base_sha": null, "created_branch": null,
            "branch": null, "detached": true, "is_main": true, "is_current": true,
            "managed": true, "active": true, "pid": 123, "locked": true,
            "dirty": true, "prunable": true
        }))
        .unwrap()
    }

    fn render(view: PanelView) -> String {
        build_panel_render(&view, 12, 120)
            .into_iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn list_draws_remote_dir_status_badges_and_action_rows() {
        let panel = WorktreeListPanelState {
            primary_root: None,
            worktrees: vec![worktree()],
            selected: 0,
        };
        let text = render(list_view(&panel));
        assert!(text.contains("> (detached) | feature [main] [current] [managed] [active] [locked] [dirty] [prunable]"));
        assert!(text.contains("+ New worktree"));
        assert!(text.contains("Prune stale worktrees"));
    }

    #[test]
    fn worktree_panels_sanitize_paths_without_changing_the_rpc_target() {
        use crate::app::handlers::worktree::handle_action_key;
        use crate::app::runtime::MockRuntimeTx;
        use crate::app::{AppState, LocalPanel};
        use crossterm::event::{KeyCode, KeyModifiers};

        let raw_path = "/srv/fea\u{202e}t\u{1b}ure\u{200b}";
        let mut entry = worktree();
        entry.path = raw_path.into();
        entry.branch = Some("ba\u{2067}d\nranch".into());
        entry.detached = false;
        entry.is_main = false;
        entry.is_current = false;
        entry.locked = false;
        let list = WorktreeListPanelState {
            worktrees: vec![entry.clone()],
            ..Default::default()
        };
        assert!(render(list_view(&list)).contains("badranch | feature"));
        let mut picker = WorktreeActionPickerState {
            worktree: entry,
            list,
            selected: 3,
            confirm_force_remove: false,
        };
        assert_eq!(
            action_view(&picker, WorktreeOpenAvailability::Available)
                .title
                .as_deref(),
            Some("Worktree /srv/feature")
        );
        picker.confirm_force_remove = true;
        assert!(
            render(action_view(&picker, WorktreeOpenAvailability::Available))
                .contains("Path: /srv/feature")
        );

        let mut app = AppState::default();
        app.runtime_info.supports_worktree_management = true;
        app.overlays.local_panel = Some(LocalPanel::WorktreeActionPicker(picker));
        let mut tx = MockRuntimeTx::default();
        assert!(handle_action_key(
            &mut app,
            KeyCode::Char('y'),
            KeyModifiers::NONE,
            &mut tx
        ));
        assert_eq!(tx.sent[0]["params"]["target"], raw_path);
    }

    #[test]
    fn action_picker_draws_remove_options_or_reason() {
        let mut picker = WorktreeActionPickerState {
            worktree: worktree(),
            list: Default::default(),
            selected: 0,
            confirm_force_remove: false,
        };
        let text = render(action_view(&picker, WorktreeOpenAvailability::Available));
        assert!(text.contains("Removal unavailable. This is the main worktree."));
        assert!(text.contains("> Open (unavailable) · This is the current checkout."));
        assert!(!text.contains("Force remove"));
        picker.worktree.is_main = false;
        picker.worktree.is_current = false;
        picker.worktree.locked = false;
        picker.selected = 3;
        let text = render(action_view(&picker, WorktreeOpenAvailability::Available));
        assert!(text.contains("  Remove\n"));
        assert!(text.contains("> Force remove (discard local changes)"));
        picker.confirm_force_remove = true;
        let text = render(action_view(&picker, WorktreeOpenAvailability::Available));
        assert!(text.contains("D:\\managed\\feature"));
        assert!(text.contains("Active: yes (PID 123) · Dirty: yes"));
        assert!(text.contains("Y remove · Esc cancel"));
        assert!(render(name_prompt_view()).contains("Name (optional)"));
    }
    #[test]
    fn open_label_explains_activity_and_switchability_for_each_checkout() {
        let mut picker = WorktreeActionPickerState {
            worktree: worktree(),
            list: Default::default(),
            selected: 0,
            confirm_force_remove: false,
        };
        picker.worktree.managed = false;
        picker.worktree.is_current = false;
        picker.worktree.prunable = false;
        let view = |picker: &WorktreeActionPickerState| {
            render(action_view(picker, WorktreeOpenAvailability::Available))
        };
        assert!(view(&picker).contains("> Open · another process is active here"));
        picker.worktree.active = false;
        assert!(view(&picker).contains("> Open\n"));
        picker.worktree.is_main = false;
        assert!(view(&picker).contains("> Open (unavailable) · This checkout is unmanaged."));
        picker.worktree.managed = true;
        picker.worktree.prunable = true;
        assert!(view(&picker).contains("> Open (unavailable) · This checkout is stale"));
        picker.worktree.prunable = false;
        assert!(view(&picker).contains("> Open\n"));
        let disabled = render(action_view(
            &picker,
            WorktreeOpenAvailability::Disabled("Fixed workspace."),
        ));
        assert!(disabled.contains("> Open (unavailable) · Fixed workspace."));
    }
}
