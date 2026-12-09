use crate::app::runtime::{send_request, RuntimeTx};
use crate::app::state::LogKind;
use crate::app::{AppState, PendingRpc, PendingRpcSlot};
use crate::protocol::{
    methods, ShellSnapshotMode, ShellSnapshotReloadParams, ShellSnapshotSetModeParams,
    ShellSnapshotStatusParams,
};

const USAGE: &str = "usage: /shell snapshot [status|reload|off|on]";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SnapshotAction {
    Status,
    Reload,
    Off,
    On,
}

fn parse_action(args: &str) -> Option<SnapshotAction> {
    let mut parts = args.split_whitespace();
    if parts.next()? != "snapshot" {
        return None;
    }
    let action = match parts.next() {
        None | Some("status") => SnapshotAction::Status,
        Some("reload") => SnapshotAction::Reload,
        Some("off") => SnapshotAction::Off,
        Some("on") => SnapshotAction::On,
        _ => return None,
    };
    if parts.next().is_some() {
        return None;
    }
    Some(action)
}

pub(super) fn handle(app: &mut AppState, tx: &mut dyn RuntimeTx, args: &str) {
    let Some(action) = parse_action(args) else {
        app.push_line(LogKind::Error, USAGE);
        return;
    };
    if !app.runtime_info.supports_shell_snapshot {
        app.push_line(
            LogKind::Error,
            "Shell snapshot management is unavailable in this runtime.",
        );
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::ShellSnapshot)
        || (action != SnapshotAction::Status && app.runtime_info.active_run_id.is_some())
    {
        app.push_line(
            LogKind::Status,
            "Wait for the current run or shell snapshot request to finish.",
        );
        return;
    }

    let result = match action {
        SnapshotAction::Status => crate::app::handlers::send_tracked_rpc(
            &mut app.rpc_pending,
            tx,
            PendingRpc::ShellSnapshotStatus,
            |tx, id| {
                send_request::<methods::ShellSnapshotStatus>(tx, id, &ShellSnapshotStatusParams {})
            },
        ),
        SnapshotAction::Reload => crate::app::handlers::send_tracked_rpc(
            &mut app.rpc_pending,
            tx,
            PendingRpc::ShellSnapshotReload,
            |tx, id| {
                send_request::<methods::ShellSnapshotReload>(tx, id, &ShellSnapshotReloadParams {})
            },
        ),
        SnapshotAction::Off => crate::app::handlers::send_tracked_rpc(
            &mut app.rpc_pending,
            tx,
            PendingRpc::ShellSnapshotSetMode,
            |tx, id| {
                send_request::<methods::ShellSnapshotSetMode>(
                    tx,
                    id,
                    &ShellSnapshotSetModeParams {
                        mode: ShellSnapshotMode::SystemBash,
                    },
                )
            },
        ),
        SnapshotAction::On => crate::app::handlers::send_tracked_rpc(
            &mut app.rpc_pending,
            tx,
            PendingRpc::ShellSnapshotSetMode,
            |tx, id| {
                send_request::<methods::ShellSnapshotSetMode>(
                    tx,
                    id,
                    &ShellSnapshotSetModeParams {
                        mode: ShellSnapshotMode::UserSnapshot,
                    },
                )
            },
        ),
    };
    if let Err(error) = result {
        app.push_error_report("send shell snapshot request", error.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::{handle, parse_action, SnapshotAction};
    use crate::app::runtime::MockRuntimeTx;
    use crate::app::{AppState, PendingRpcSlot};

    #[test]
    fn parses_shell_snapshot_subcommands() {
        assert_eq!(parse_action("snapshot"), Some(SnapshotAction::Status));
        assert_eq!(
            parse_action("snapshot status"),
            Some(SnapshotAction::Status)
        );
        assert_eq!(
            parse_action("snapshot reload"),
            Some(SnapshotAction::Reload)
        );
        assert_eq!(parse_action("snapshot off"), Some(SnapshotAction::Off));
        assert_eq!(parse_action("snapshot on"), Some(SnapshotAction::On));
        assert_eq!(parse_action(""), None);
        assert_eq!(parse_action("status"), None);
        assert_eq!(parse_action("snapshot unknown"), None);
        assert_eq!(parse_action("snapshot reload extra"), None);
    }

    #[test]
    fn shell_snapshot_dispatches_expected_rpc_and_guards_active_run() {
        let mut tx = MockRuntimeTx::default();
        let mut app = AppState::default();
        app.runtime_info.supports_shell_snapshot = true;
        handle(&mut app, &mut tx, "snapshot status");
        assert!(app.rpc_pending.has_slot(PendingRpcSlot::ShellSnapshot));
        assert_eq!(tx.sent.len(), 1);
        assert_eq!(tx.sent[0]["method"], "shell.snapshot.status");

        app.rpc_pending.remove_slot(PendingRpcSlot::ShellSnapshot);
        app.runtime_info.active_run_id = Some("run-1".into());
        handle(&mut app, &mut tx, "snapshot reload");
        assert!(!app.rpc_pending.has_slot(PendingRpcSlot::ShellSnapshot));
        assert_eq!(tx.sent.len(), 1);
    }
}
