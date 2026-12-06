use crate::app::handlers::runtime_response::sandbox::{send_sandbox_get, send_sandbox_set};
use crate::app::runtime::RuntimeTx;
use crate::app::state::LogKind;
use crate::app::{AppState, PendingRpc, PendingRpcSlot, SandboxCommandRpc};
use crate::protocol::SandboxMode;

const USAGE: &str = "usage: /sandbox [status|readonly|workspace-write|full-access]";

#[derive(Debug, Clone, PartialEq, Eq)]
enum SandboxAction {
    Pick,
    Status,
    Set(SandboxMode),
}

fn parse_action(args: &str) -> Option<SandboxAction> {
    match args {
        "" => Some(SandboxAction::Pick),
        "status" => Some(SandboxAction::Status),
        "readonly" => Some(SandboxAction::Set(SandboxMode::Readonly)),
        "workspace-write" => Some(SandboxAction::Set(SandboxMode::WorkspaceWrite)),
        "full-access" => Some(SandboxAction::Set(SandboxMode::FullAccess)),
        _ => None,
    }
}

pub(super) fn handle(app: &mut AppState, tx: &mut dyn RuntimeTx, args: &str) {
    let Some(action) = parse_action(args) else {
        app.push_line(LogKind::Error, USAGE);
        return;
    };
    if !app.runtime_info.supports_sandbox_mode_management {
        app.push_line(
            LogKind::Error,
            "Sandbox mode management is unavailable in this runtime.",
        );
        return;
    }
    if app.rpc_pending.has_slot(PendingRpcSlot::SandboxCommand)
        || app.rpc_pending.has_slot(PendingRpcSlot::SandboxSet)
    {
        app.push_line(
            LogKind::Status,
            "Wait for the current sandbox request to finish.",
        );
        return;
    }
    if !matches!(action, SandboxAction::Status) && app.runtime_info.active_run_id.is_some() {
        app.push_line(
            LogKind::Status,
            "Wait for the current run to finish before changing sandbox mode.",
        );
        return;
    }
    match action {
        SandboxAction::Pick => match send_sandbox_get(tx) {
            Ok(id) => {
                app.rpc_pending
                    .insert(id, PendingRpc::SandboxCommand(SandboxCommandRpc::Pick));
            }
            Err(error) => app.push_error_report("send sandbox.get request", error),
        },
        SandboxAction::Status => match send_sandbox_get(tx) {
            Ok(id) => {
                app.rpc_pending
                    .insert(id, PendingRpc::SandboxCommand(SandboxCommandRpc::Status));
            }
            Err(error) => app.push_error_report("send sandbox.get request", error),
        },
        SandboxAction::Set(mode) => match send_sandbox_set(tx, mode) {
            Ok(id) => {
                app.rpc_pending.insert(id, PendingRpc::SandboxSet);
            }
            Err(error) => app.push_error_report("send sandbox.set request", error),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_action, SandboxAction};
    use crate::protocol::SandboxMode;

    #[test]
    fn parses_sandbox_command_arguments() {
        assert_eq!(parse_action(""), Some(SandboxAction::Pick));
        assert_eq!(parse_action("status"), Some(SandboxAction::Status));
        assert_eq!(
            parse_action("readonly"),
            Some(SandboxAction::Set(SandboxMode::Readonly))
        );
        assert_eq!(
            parse_action("workspace-write"),
            Some(SandboxAction::Set(SandboxMode::WorkspaceWrite))
        );
        assert_eq!(
            parse_action("full-access"),
            Some(SandboxAction::Set(SandboxMode::FullAccess))
        );
        assert_eq!(parse_action("invalid"), None);
        assert_eq!(parse_action("readonly extra"), None);
    }
}
