use super::formatters::push_rpc_error;
use crate::app::runtime::RpcResponse;
use crate::app::state::LogKind;
use crate::app::AppState;
use crate::protocol::{decode_result, methods, McpListResult, McpListServer, McpReloadResult};

pub(super) fn handle_mcp_list_response(
    app: &mut AppState,
    response: RpcResponse,
    detail_id: Option<&str>,
) {
    if let Some(error) = response.error {
        push_rpc_error(app, "mcp.list", &error);
        return;
    }
    if let Some(result) = response.result {
        match decode_result::<methods::McpList>(result) {
            Ok(result) => apply_mcp_list_result(app, &result, detail_id),
            Err(error) => super::push_protocol_mismatch(app, &error),
        }
    }
}

pub(super) fn handle_mcp_reload_response(app: &mut AppState, response: RpcResponse) {
    if let Some(error) = response.error {
        push_rpc_error(app, "mcp.reload", &error);
        return;
    }
    if let Some(result) = response.result {
        match decode_result::<methods::McpReload>(result) {
            Ok(result) => apply_mcp_reload_result(app, &result),
            Err(error) => super::push_protocol_mismatch(app, &error),
        }
    }
}

/// `transport source enabled state tools` of one server.
fn columns(server: &McpListServer) -> String {
    let mut base = format!(
        "{} {} {} {} {}",
        server.transport.as_str(),
        server.source.as_ref().map_or("-", |source| source.as_str()),
        server.enabled,
        server.state.as_str(),
        server.tools.unwrap_or(0)
    );
    if let Some(loading) = &server.tool_loading {
        base.push_str(&format!(" loading={}", loading.as_str()));
    }
    if server.dirty == Some(true) {
        base.push_str(" dirty");
    }
    base
}

fn apply_mcp_reload_result(app: &mut AppState, result: &McpReloadResult) {
    if result.reloaded.is_empty() {
        app.push_line(LogKind::Status, "MCP reload: no servers reloaded");
    } else {
        app.push_line(
            LogKind::Status,
            format!("MCP reloaded: {}", result.reloaded.join(", ")),
        );
    }
    if result.deferred_agent_update == Some(true) {
        app.push_line(
            LogKind::Status,
            "  active run in progress; updated eager MCP tools will apply on the next run",
        );
    }
    apply_mcp_list_result(
        app,
        &McpListResult {
            servers: result.servers.clone(),
        },
        None,
    );
}

fn apply_mcp_list_result(app: &mut AppState, result: &McpListResult, detail_id: Option<&str>) {
    let servers = &result.servers;
    if servers.is_empty() {
        app.push_line(LogKind::Status, "no MCP servers configured");
        app.push_line(LogKind::Space, "");
        return;
    }

    if let Some(detail_id) = detail_id {
        let Some(server) = servers.iter().find(|entry| entry.id == detail_id) else {
            app.push_line(LogKind::Error, format!("MCP server not found: {detail_id}"));
            app.push_line(LogKind::Space, "");
            return;
        };
        app.push_line(LogKind::Status, format!("MCP {}", server.id));
        app.push_line(
            LogKind::Status,
            format!(
                "  transport={} source={} enabled={} state={} tools={}",
                server.transport.as_str(),
                server.source.as_ref().map_or("-", |source| source.as_str()),
                server.enabled,
                server.state.as_str(),
                server.tools.unwrap_or(0)
            ),
        );
        if let Some(loading) = &server.tool_loading {
            app.push_line(
                LogKind::Status,
                format!("  tool_loading={}", loading.as_str()),
            );
        }
        if let Some(last_error) = &server.last_error {
            app.push_line(LogKind::Error, format!("  last_error={last_error}"));
        }
        if let Some(last_connected_at) = &server.last_connected_at {
            app.push_line(
                LogKind::Status,
                format!("  last_connected_at={last_connected_at}"),
            );
        }
        app.push_line(LogKind::Space, "");
        return;
    }

    app.push_line(
        LogKind::Status,
        "MCP servers: id transport source enabled state tools",
    );
    for server in servers {
        app.push_line(
            LogKind::Status,
            format!("{} {}", server.id, columns(server)),
        );
    }
    app.push_line(LogKind::Space, "");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::app_state::{PendingRpc, PendingRpcSlot};
    use crate::app::handlers::command::handle_enter;
    use crate::app::runtime::RuntimeTx;
    use serde_json::json;

    #[derive(Default)]
    struct CaptureTx {
        seq: u64,
        sent: Vec<String>,
    }

    impl RuntimeTx for CaptureTx {
        fn next_id(&mut self) -> String {
            self.seq += 1;
            format!("req-{}", self.seq)
        }

        fn send_line(&mut self, line: &str) -> std::io::Result<()> {
            self.sent.push(line.to_string());
            Ok(())
        }
    }

    fn all_log_text(app: &AppState) -> String {
        app.log
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.text.as_str())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn run_command(app: &mut AppState, tx: &mut CaptureTx, text: &str) {
        app.input.clear();
        for ch in text.chars() {
            app.input.insert_char(ch);
        }
        let mut effects = Vec::new();
        handle_enter(app, tx, &mut effects);
    }

    #[test]
    fn mcp_reload_command_sends_request_and_blocks_duplicate_while_pending() {
        let mut app = AppState::default();
        app.runtime_info.supports_mcp_reload = true;
        let mut tx = CaptureTx::default();

        run_command(&mut app, &mut tx, "/mcp reload github");
        assert_eq!(tx.sent.len(), 1);
        assert!(tx.sent[0].contains("\"method\":\"mcp.reload\""));
        assert!(tx.sent[0].contains("\"server_id\":\"github\""));
        assert!(app.rpc_pending.has_slot(PendingRpcSlot::McpReload));

        // Second reload while first is still pending is rejected cleanly.
        run_command(&mut app, &mut tx, "/mcp reload linear");
        assert_eq!(tx.sent.len(), 1);
        assert!(all_log_text(&app).contains("MCP reload already in progress"));
    }

    #[test]
    fn mcp_configured_command_sends_configured_scope() {
        let mut app = AppState::default();
        app.runtime_info.supports_mcp_list = true;
        let mut tx = CaptureTx::default();

        run_command(&mut app, &mut tx, "/mcp configured");
        assert_eq!(tx.sent.len(), 1);
        assert!(tx.sent[0].contains("\"method\":\"mcp.list\""));
        assert!(tx.sent[0].contains("\"scope\":\"configured\""));
        assert!(matches!(
            app.rpc_pending.take("req-1"),
            Some(PendingRpc::McpList { detail_id: None })
        ));
    }

    #[test]
    fn mcp_reload_response_renders_reloaded_servers_and_deferred_notice() {
        let mut app = AppState::default();
        handle_mcp_reload_response(
            &mut app,
            RpcResponse {
                id: "req-1".to_string(),
                result: Some(json!({
                    "reloaded": ["github"],
                    "deferred_agent_update": true,
                    "servers": [{
                        "id": "github",
                        "transport": "http",
                        "source": "global",
                        "enabled": true,
                        "state": "ready",
                        "tool_loading": "eager",
                        "dirty": true,
                        "tools": 3
                    }]
                })),
                error: None,
            },
        );
        let text = all_log_text(&app);
        assert!(text.contains("MCP reloaded: github"));
        assert!(text.contains("updated eager MCP tools will apply on the next run"));
        assert!(text.contains("loading=eager dirty"));
    }
}
