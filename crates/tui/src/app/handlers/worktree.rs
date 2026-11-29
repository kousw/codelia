use std::io;

use crossterm::event::{KeyCode, KeyModifiers};

use super::panels::navigate_pick_list;
use crate::app::runtime::{
    send_worktree_create, send_worktree_list, send_worktree_prune, send_worktree_remove, RuntimeTx,
};
use crate::app::state::worktree::WorktreeOpenState;
use crate::app::state::{
    worktree_branch_label, LogKind, WorktreeActionPickerState, WorktreeNamePromptState,
};
use crate::app::{AppState, LocalPanel, PendingRpc, PendingRpcSlot};
use crate::protocol::{WorktreeCreateParams, WorktreeEntry, WorktreeRemoveParams};

pub(super) enum WorktreeOperation {
    List,
    Create(WorktreeCreateParams),
    Remove(WorktreeRemoveParams),
    Prune,
}

pub(super) fn request(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    operation: WorktreeOperation,
    refresh: bool,
) {
    if !app.runtime_info.supports_worktree_management {
        app.push_line(
            LogKind::Status,
            "Worktree management is unavailable in this runtime.",
        );
        return;
    }
    if app.worktree_rpc_pending() {
        app.push_line(
            LogKind::Status,
            "Wait for the current worktree request to finish.",
        );
        return;
    }
    match operation {
        WorktreeOperation::List => send(app, tx, PendingRpc::WorktreeList, send_worktree_list),
        WorktreeOperation::Create(params) => {
            send(app, tx, PendingRpc::WorktreeCreate { refresh }, |tx, id| {
                send_worktree_create(tx, id, &params)
            });
        }
        WorktreeOperation::Remove(params) => {
            send(app, tx, PendingRpc::WorktreeRemove { refresh }, |tx, id| {
                send_worktree_remove(tx, id, &params)
            });
        }
        WorktreeOperation::Prune => {
            send(
                app,
                tx,
                PendingRpc::WorktreePrune { refresh },
                send_worktree_prune,
            );
        }
    }
}

fn send(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    pending: PendingRpc,
    send: impl FnOnce(&mut dyn RuntimeTx, &str) -> io::Result<()>,
) {
    let id = tx.next_id();
    app.rpc_pending.insert(id.clone(), pending);
    if let Err(error) = send(tx, &id) {
        app.rpc_pending.take(&id);
        app.push_error_report("Send worktree request", error.to_string());
    }
}

pub(crate) fn handle_list_key(app: &mut AppState, key: KeyCode, tx: &mut dyn RuntimeTx) -> bool {
    let pending = app.worktree_rpc_pending();
    let Some(LocalPanel::WorktreeList(list)) = app.overlays.local_panel.as_mut() else {
        return false;
    };
    let worktree_count = list.worktrees.len();
    let row_count = worktree_count + 2;
    match key {
        KeyCode::Esc => {
            app.overlays.local_panel = None;
            app.rpc_pending.remove_slot(PendingRpcSlot::WorktreeList);
        }
        KeyCode::Enter if pending => {
            app.push_line(
                LogKind::Status,
                "Wait for the current worktree request to finish.",
            );
        }
        KeyCode::Enter if list.selected == worktree_count + 1 => {
            request(app, tx, WorktreeOperation::Prune, true);
        }
        KeyCode::Enter => {
            let prompt_or_picker = match list.worktrees.get(list.selected).cloned() {
                Some(worktree) => LocalPanel::WorktreeActionPicker(WorktreeActionPickerState {
                    worktree,
                    list: std::mem::take(list),
                    selected: 0,
                    confirm_force_remove: false,
                }),
                None => LocalPanel::WorktreeNamePrompt(WorktreeNamePromptState {
                    list: std::mem::take(list),
                    input: Default::default(),
                }),
            };
            app.overlays.local_panel = Some(prompt_or_picker);
        }
        KeyCode::PageUp => list.selected = list.selected.saturating_sub(5),
        KeyCode::PageDown => list.selected = (list.selected + 5).min(row_count - 1),
        _ => return navigate_pick_list(&mut list.selected, row_count, key),
    }
    true
}

pub(crate) fn handle_action_key(
    app: &mut AppState,
    key: KeyCode,
    modifiers: KeyModifiers,
    tx: &mut dyn RuntimeTx,
) -> bool {
    let Some(LocalPanel::WorktreeActionPicker(picker)) = app.overlays.local_panel.as_mut() else {
        return false;
    };
    let can_remove = picker.removal_block().is_none();
    if picker.confirm_force_remove {
        match key {
            KeyCode::Esc | KeyCode::Char('n' | 'N') => picker.confirm_force_remove = false,
            KeyCode::Char('y' | 'Y')
                if can_remove && (modifiers - KeyModifiers::SHIFT).is_empty() =>
            {
                let target = picker.worktree.path.clone();
                app.overlays.local_panel =
                    Some(LocalPanel::WorktreeList(std::mem::take(&mut picker.list)));
                request(
                    app,
                    tx,
                    WorktreeOperation::Remove(WorktreeRemoveParams {
                        target,
                        force: Some(true),
                    }),
                    true,
                );
            }
            _ => {}
        }
        return true;
    }
    if key == KeyCode::Enter && picker.selected == 3 && can_remove {
        picker.confirm_force_remove = true;
        return true;
    }
    if !matches!(key, KeyCode::Enter | KeyCode::Esc) {
        let count = if can_remove { 4 } else { 2 };
        return navigate_pick_list(&mut picker.selected, count, key);
    }

    if key == KeyCode::Enter && picker.selected == 0 {
        if let Some(reason) = app
            .worktree_open_availability
            .target_block(&picker.worktree)
        {
            app.push_line(LogKind::Status, format!("Open unavailable. {reason}"));
            return true;
        }
        app.worktree_open = WorktreeOpenState::Requested {
            entry: Box::new(picker.worktree.clone()),
            primary_root: picker.list.primary_root.clone(),
        };
    }

    let Some(LocalPanel::WorktreeActionPicker(picker)) = app.overlays.local_panel.take() else {
        return false;
    };
    app.overlays.local_panel = Some(LocalPanel::WorktreeList(picker.list));
    if key == KeyCode::Enter {
        match picker.selected {
            1 => inspect(app, &picker.worktree),
            2 if can_remove => request(
                app,
                tx,
                WorktreeOperation::Remove(WorktreeRemoveParams {
                    target: picker.worktree.path,
                    force: Some(false),
                }),
                true,
            ),
            _ => {}
        }
    }
    true
}

pub(crate) fn close_name_prompt(app: &mut AppState, submit: bool, tx: &mut dyn RuntimeTx) {
    let Some(LocalPanel::WorktreeNamePrompt(prompt)) = app.overlays.local_panel.take() else {
        return;
    };
    app.overlays.local_panel = Some(LocalPanel::WorktreeList(prompt.list));
    if submit {
        let input = prompt.input.current();
        let name = input.trim();
        let params = WorktreeCreateParams {
            name: (!name.is_empty()).then(|| name.to_owned()),
            ..Default::default()
        };
        request(app, tx, WorktreeOperation::Create(params), true);
    }
}

fn inspect(app: &mut AppState, worktree: &WorktreeEntry) {
    let dirty = match worktree.dirty {
        Some(true) => "yes",
        Some(false) => "no",
        None => "unknown",
    };
    let lock = if worktree.locked {
        worktree.lock_reason.as_deref().unwrap_or("yes")
    } else {
        "no"
    };
    let pid = worktree
        .pid
        .map(|pid| pid.to_string())
        .unwrap_or_else(|| "-".into());
    app.push_line(LogKind::Status, format!("Worktree {}", worktree.path));
    app.push_line(
        LogKind::Status,
        format!(
            "Branch: {} · HEAD: {} · Base: {} · Created branch: {}",
            worktree_branch_label(worktree),
            worktree.head_sha.as_deref().unwrap_or("-"),
            worktree.base_sha.as_deref().unwrap_or("-"),
            worktree.created_branch.as_deref().unwrap_or("-"),
        ),
    );
    app.push_line(
        LogKind::Status,
        format!(
            "PID: {pid} · Locked: {lock} · Dirty: {dirty} · Prunable: {}",
            worktree.prunable
        ),
    );
}
