use crate::app::runtime::{send_request, RpcResponse, RuntimeTx};
use crate::app::state::LogKind;
use crate::app::{AppState, PendingRpc};
use crate::protocol::{decode_result, methods, SandboxGetParams};

pub(crate) fn send_sandbox_get(tx: &mut dyn RuntimeTx) -> Result<String, String> {
    let id = tx.next_id();
    send_request::<methods::SandboxGet>(tx, &id, &SandboxGetParams {})
        .map_err(|_| "Could not send sandbox.get to the SSH runtime.".to_owned())?;
    Ok(id)
}

pub(crate) fn apply_sandbox_response(app: &mut AppState, response: RpcResponse) {
    let sandbox = response
        .result
        .and_then(|result| decode_result::<methods::SandboxGet>(result).ok());
    if let (Some(remote), Some(sandbox), None) = (&mut app.remote, sandbox, response.error) {
        remote.confirm_sandbox(sandbox);
    } else {
        app.push_line(
            LogKind::Status,
            "Remote sandbox mode could not be confirmed by sandbox.get.",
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
