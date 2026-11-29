use crate::app::handlers::worktree::{request, WorktreeOperation};
use crate::app::runtime::{send_worktree_list, RpcResponse, RuntimeTx};
use crate::app::state::{worktree_branch_label, LogKind, WorktreeListPanelState};
use crate::app::{AppState, LocalPanel, PendingRpc};
use crate::protocol::{
    methods, rpc_error_code, ClientRequest, WorktreeErrorData, WorktreeErrorDataReason,
};

pub(super) fn request_checkout(app: &mut AppState, tx: &mut dyn RuntimeTx) {
    let id = tx.next_id();
    app.rpc_pending
        .insert(id.clone(), PendingRpc::WorktreeCheckout);
    // The checkout badge is advisory. A failed send must not interfere with startup.
    if send_worktree_list(tx, &id).is_err() {
        app.rpc_pending.take(&id);
    }
}

pub(super) fn handle_checkout(app: &mut AppState, response: RpcResponse) {
    // Local runtimes can advertise worktree support outside a Git repository.
    // Leave the badge hidden on an error and report it if the user runs /worktree.
    if response.error.is_none() {
        if let Some(list) = response
            .result
            .and_then(|value| crate::protocol::decode_result::<methods::WorktreeList>(value).ok())
        {
            app.update_checkout(&list, None);
        }
    }
}

pub(super) fn handle_list(app: &mut AppState, response: RpcResponse) {
    let Some(result) = decode::<methods::WorktreeList>(app, response) else {
        return;
    };
    app.update_checkout(&result, None);
    let selected = match &app.overlays.local_panel {
        Some(LocalPanel::WorktreeList(panel)) => panel.selected.min(result.worktrees.len() + 1),
        None => 0,
        // A delayed list must not replace an unrelated local interaction.
        Some(_) => return,
    };
    app.overlays.local_panel = Some(LocalPanel::WorktreeList(WorktreeListPanelState {
        primary_root: result.primary_root,
        worktrees: result.worktrees,
        selected,
    }));
}

pub(super) fn handle_create(
    app: &mut AppState,
    response: RpcResponse,
    tx: &mut dyn RuntimeTx,
    refresh: bool,
) {
    let Some(result) = decode::<methods::WorktreeCreate>(app, response) else {
        return;
    };
    app.push_line(
        LogKind::Status,
        format!(
            "Created worktree {} · {}",
            result.worktree.path,
            worktree_branch_label(&result.worktree)
        ),
    );
    app.push_line(
        LogKind::Status,
        format!(
            "Copied {} file(s), skipped {}.",
            result.copied_files.as_ref().map_or(0, Vec::len),
            result.skipped_files.as_ref().map_or(0, Vec::len),
        ),
    );
    if let Some(warning) = result.include_policy_warning {
        app.push_line(
            LogKind::Status,
            format!("File inclusion policy: {}.", warning.as_str()),
        );
    }
    if let Some(setup) = result.setup_command {
        let outcome = match (setup.exit_code, setup.reason) {
            (Some(code), _) => format!(" (exit {code})"),
            (None, Some(reason)) => format!(" ({})", setup_reason_label(&reason)),
            _ => String::new(),
        };
        app.push_line(
            LogKind::Status,
            format!(
                "Worktree setup {}{outcome}.",
                setup_status_label(&setup.status)
            ),
        );
    }
    refresh_list(app, tx, refresh);
}

fn setup_status_label(status: &crate::protocol::WorktreeCreateResultSetupCommandStatus) -> &str {
    use crate::protocol::WorktreeCreateResultSetupCommandStatus as Status;
    match status {
        Status::Unknown(_) => "returned an unknown status",
        _ => status.as_str(),
    }
}

fn setup_reason_label(reason: &crate::protocol::WorktreeCreateResultSetupCommandReason) -> &str {
    use crate::protocol::WorktreeCreateResultSetupCommandReason as Reason;
    match reason {
        Reason::Unknown(_) => "unknown reason",
        _ => reason.as_str(),
    }
}

pub(super) fn handle_remove(
    app: &mut AppState,
    response: RpcResponse,
    tx: &mut dyn RuntimeTx,
    refresh: bool,
) {
    let Some(result) = decode::<methods::WorktreeRemove>(app, response) else {
        return;
    };
    app.push_line(
        LogKind::Status,
        format!("Removed worktree {}.", result.removed_path),
    );
    if let Some(branch) = result.deleted_branch {
        app.push_line(LogKind::Status, format!("Deleted branch {branch}."));
    }
    refresh_list(app, tx, refresh);
}

pub(super) fn handle_prune(
    app: &mut AppState,
    response: RpcResponse,
    tx: &mut dyn RuntimeTx,
    refresh: bool,
) {
    let Some(result) = decode::<methods::WorktreePrune>(app, response) else {
        return;
    };
    app.push_line(
        LogKind::Status,
        format!(
            "Pruned {} worktree state record(s), cleared {} stale PID(s), removed {} empty container(s).",
            result.pruned_state_count, result.cleared_pid_count, result.removed_empty_containers,
        ),
    );
    refresh_list(app, tx, refresh);
}

fn refresh_list(app: &mut AppState, tx: &mut dyn RuntimeTx, refresh: bool) {
    if refresh && matches!(app.overlays.local_panel, Some(LocalPanel::WorktreeList(_))) {
        request(app, tx, WorktreeOperation::List, false);
    }
}

fn decode<R: ClientRequest>(app: &mut AppState, response: RpcResponse) -> Option<R::Result> {
    if let Some(error) = response.error {
        let data = error
            .get("data")
            .cloned()
            .and_then(|data| serde_json::from_value::<WorktreeErrorData>(data).ok());
        let code = error.get("code").and_then(serde_json::Value::as_i64);
        let message = match (data, code) {
            (Some(data), _) => error_message(data),
            (None, Some(rpc_error_code::METHOD_NOT_FOUND)) => {
                "Worktree management is unavailable in this runtime.".into()
            }
            _ => "The runtime rejected the worktree request.".into(),
        };
        app.push_line(LogKind::Error, format!("{}: {message}", R::METHOD));
        return None;
    }
    let Some(result) = response.result else {
        app.push_line(
            LogKind::Error,
            format!("{}: The runtime did not return a result.", R::METHOD),
        );
        return None;
    };
    super::decode_response_result::<R>(app, result)
}

fn error_message(data: WorktreeErrorData) -> String {
    use WorktreeErrorDataReason as Reason;
    let reason = data.reason;
    let message = match reason {
        Reason::NotGitRepo => "The current workspace is outside a Git repository.",
        Reason::WorkspaceUnavailable => "The current workspace is unavailable.",
        Reason::GitUnavailable => "Git is unavailable on the runtime host.",
        Reason::InvalidCommit => "The base reference could not be resolved to a commit.",
        Reason::InvalidWorktreeName => "The worktree name is invalid.",
        Reason::DirtyWorktree => {
            "The worktree has local changes. Use force removal only if they can be discarded."
        }
        Reason::ActiveWorktree => "The worktree is in use by an active process.",
        Reason::AmbiguousWorktreeTarget => {
            let targets = data
                .matching_targets
                .unwrap_or_default()
                .into_iter()
                .filter(|name| {
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
                })
                .collect::<Vec<_>>();
            if !targets.is_empty() {
                return format!(
                    "Multiple managed worktrees match. Use an exact target: {}.",
                    targets.join(", ")
                );
            }
            "Multiple managed worktrees match. Use the full checkout name or path."
        }
        Reason::WorktreeLocked => "The worktree is locked.",
        Reason::UnmanagedWorktree => "Codelia can only remove worktrees it manages.",
        Reason::WorktreeBranchConflict => "The worktree branch already exists.",
        Reason::RuntimeBusy | Reason::WorktreeStateBusy => {
            "The worktree is busy. Try again once the current operation finishes."
        }
        Reason::WorktreeManagementUnavailable => {
            "Worktree management is unavailable in this runtime."
        }
        Reason::Unknown(_) => "The runtime rejected the worktree request.",
        _ => return format!("Worktree operation failed ({}).", reason.as_str()),
    };
    message.to_owned()
}
