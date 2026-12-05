use super::formatters::push_rpc_error;
use crate::app::runtime::RpcResponse;
use crate::app::state::LogKind;
use crate::app::AppState;
use crate::protocol::{decode_result, methods, ClientRequest, ShellSnapshotStatusResult};

fn push_status(app: &mut AppState, label: &str, status: &ShellSnapshotStatusResult) {
    app.push_line(
        LogKind::Status,
        format!(
            "{label} epoch #{} · mode={} · state={} · {} ({}) · probe={}",
            status.epoch_id,
            status.mode.as_str(),
            status.state.as_str(),
            status.dialect.as_str(),
            status.executable,
            status.probe_mode.as_str(),
        ),
    );
    app.push_line(
        LogKind::Status,
        format!(
            "  source={} · functions={} · aliases={} · dropped={}",
            status.source_shell, status.function_count, status.alias_count, status.dropped_count,
        ),
    );
    for diagnostic in &status.diagnostics {
        app.push_line(LogKind::Status, format!("  note: {diagnostic}"));
    }
}

fn decode_snapshot<M: ClientRequest>(
    app: &mut AppState,
    command: &str,
    missing_message: &str,
    response: RpcResponse,
) -> Option<M::Result> {
    if let Some(error) = response.error {
        push_rpc_error(app, command, &error);
        return None;
    }
    let Some(result) = response.result else {
        app.push_line(LogKind::Error, missing_message);
        return None;
    };
    match decode_result::<M>(result) {
        Ok(decoded) => Some(decoded),
        Err(error) => {
            super::push_protocol_mismatch(app, &error);
            None
        }
    }
}

pub(super) fn handle_status(app: &mut AppState, response: RpcResponse) {
    if let Some(status) = decode_snapshot::<methods::ShellSnapshotStatus>(
        app,
        "/shell snapshot",
        "The runtime did not report a shell snapshot status.",
        response,
    ) {
        push_status(app, "Shell snapshot", &status);
    }
}

pub(super) fn handle_reload(app: &mut AppState, response: RpcResponse) {
    if let Some(reload) = decode_snapshot::<methods::ShellSnapshotReload>(
        app,
        "/shell snapshot reload",
        "The runtime did not report a shell snapshot reload result.",
        response,
    ) {
        let label = if reload.reloaded {
            "Reloaded shell snapshot:"
        } else {
            "Shell snapshot unchanged:"
        };
        push_status(app, label, &reload.status);
    }
}

pub(super) fn handle_set_mode(app: &mut AppState, response: RpcResponse) {
    if let Some(status) = decode_snapshot::<methods::ShellSnapshotSetMode>(
        app,
        "/shell snapshot",
        "The runtime did not report the updated shell snapshot mode.",
        response,
    ) {
        push_status(app, "Updated shell snapshot:", &status);
    }
}

#[cfg(test)]
mod tests {
    use super::handle_status;
    use crate::app::runtime::RpcResponse;
    use crate::app::AppState;
    use serde_json::json;

    #[test]
    fn formats_shell_snapshot_status_response() {
        let mut app = AppState::default();
        handle_status(
            &mut app,
            RpcResponse {
                id: "1".into(),
                result: Some(json!({
                    "epoch_id": 2,
                    "mode": "user-snapshot",
                    "state": "full-snapshot",
                    "dialect": "zsh",
                    "executable": "/bin/zsh",
                    "source_shell": "/bin/zsh",
                    "probe_mode": "confined",
                    "function_count": 3,
                    "alias_count": 4,
                    "dropped_count": 1,
                    "created_at": "2026-12-05T00:00:00.000Z",
                    "diagnostics": ["excluded interactive prompt hook"]
                })),
                error: None,
            },
        );
        let lines: Vec<String> = app.log.iter().map(|entry| entry.plain_text()).collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains("epoch #2"));
        assert!(lines[0].contains("mode=user-snapshot"));
        assert!(lines[0].contains("state=full-snapshot"));
        assert!(lines[1].contains("functions=3"));
        assert!(lines[1].contains("aliases=4"));
        assert!(lines[2].contains("excluded interactive prompt hook"));
    }
}
