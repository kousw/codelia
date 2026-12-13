use crate::app::state::{LogKind, LogLine};
use crate::protocol::{IncomingMessage, ServerNotification, ServerRequest};
use serde_json::Value;

mod common;
mod diff;
mod errors;
mod events;
mod notifications;
mod subagents;
mod tool_render;
mod types;

use self::common::{parse_runtime_log_line, summary_line};
pub(crate) use self::errors::RunErrorPresentation;
pub(crate) use self::notifications::{
    format_metrics_diagnostic_lines, format_summary_diagnostic_lines,
};
pub(crate) use self::types::{
    AgentMsg, ClientToolCancel, ClientToolMsg, ClientToolRejection, ClientToolRequest,
    CompactionPhase, GoalNotification, PermissionPreviewUpdate, PermissionReadyUpdate,
    ReplayProgressEvent, RpcResponse, RunControlMsg, RuntimeMsg, ServerUiMsg, ToolCallResultUpdate,
    UiConfirmRequest, UiPickRequest, UiPromptRequest,
};

/// Wire decoding: catalogued methods decode through the generated protocol
/// types and go to the presentation modules (`events`, `notifications`).
/// Returns `None` for methods outside the catalog or non-RPC JSON values.
fn typed_output(
    value: Value,
    history_pending: bool,
    active_run_id: Option<&str>,
) -> Option<RuntimeMsg> {
    match IncomingMessage::classify(value)? {
        IncomingMessage::Request { id, method, params } => {
            match ServerRequest::decode(&method, params) {
                Ok(ServerRequest::ClientToolCall(params)) => {
                    Some(events::client_tool_call_output(id, params))
                }
                Ok(ServerRequest::UiConfirmRequest(params)) => {
                    Some(notifications::confirm_request_output(id, params))
                }
                Ok(ServerRequest::UiPromptRequest(params)) => {
                    Some(notifications::prompt_request_output(id, params))
                }
                Ok(ServerRequest::UiPickRequest(params)) => {
                    Some(notifications::pick_request_output(id, params))
                }
                Ok(ServerRequest::Unknown { .. }) => None,
                Err(error) => Some(RuntimeMsg::ClientTool(ClientToolMsg::RejectMalformed {
                    rejection: ClientToolRejection {
                        id,
                        method,
                        message: error.to_string(),
                    },
                    lines: protocol_mismatch_lines(&error),
                })),
            }
        }
        IncomingMessage::Notification { method, params } => {
            // Capture lightweight metadata before moving `params` into decoding
            // so unreadable `agent.event` notifications can still report context.
            let agent_event_meta = (method == "agent.event").then(|| {
                (
                    params["run_id"].as_str().map(str::to_owned),
                    params["meta"]["replayed"].as_bool(),
                    params["event"]["type"].as_str().map(str::to_owned),
                )
            });
            match ServerNotification::decode(&method, params) {
                Ok(ServerNotification::AgentEvent(notify)) => Some(events::agent_event_output(
                    notify,
                    history_pending,
                    active_run_id,
                )),
                Ok(ServerNotification::RunStatus(notify)) => {
                    Some(events::run_status_output(notify))
                }
                Ok(ServerNotification::RunMetrics(notify)) => {
                    Some(events::run_metrics_output(notify))
                }
                Ok(ServerNotification::ClientToolCancel(notify)) => {
                    Some(events::client_tool_cancel_output(notify))
                }
                Ok(ServerNotification::UiPickCancelled(notify)) => {
                    Some(notifications::pick_cancelled_output(notify))
                }
                Ok(ServerNotification::RunContext(notify)) => {
                    Some(notifications::run_context_output(notify))
                }
                Ok(ServerNotification::RunSummary(notify)) => {
                    Some(notifications::run_summary_output(notify))
                }
                Ok(ServerNotification::GoalUpdated(snapshot))
                | Ok(ServerNotification::GoalCleared(snapshot)) => {
                    Some(notifications::goal_updated_output(snapshot))
                }
                Ok(ServerNotification::GoalReady(offer)) => {
                    Some(notifications::goal_ready_output(offer))
                }
                // Opt-in notifications this client does not request.
                Ok(ServerNotification::RunContextUsage(_))
                | Ok(ServerNotification::TaskProgress(_))
                | Ok(ServerNotification::AuthLoginStatus(_)) => Some(RuntimeMsg::Ignored),
                Ok(ServerNotification::Unknown { .. }) => None,
                Err(error) => {
                    if let Some((run_id, replayed, event_type)) = agent_event_meta {
                        Some(unreadable_agent_event(
                            run_id.as_deref(),
                            replayed,
                            event_type.as_deref(),
                            &error,
                            history_pending,
                            active_run_id,
                        ))
                    } else {
                        Some(RuntimeMsg::LogLines(protocol_mismatch_lines(&error)))
                    }
                }
            }
        }
        IncomingMessage::Response { id, result, error } => {
            Some(RuntimeMsg::RpcResponse(RpcResponse { id, result, error }))
        }
    }
}

fn unreadable_agent_event(
    run_id: Option<&str>,
    replayed: Option<bool>,
    event_type: Option<&str>,
    error: &crate::protocol::DecodeError,
    history_pending: bool,
    active_run_id: Option<&str>,
) -> RuntimeMsg {
    if is_replayed_event(replayed, run_id, history_pending, active_run_id) {
        return events::unreadable_history_event_output(event_type);
    }

    let lines = protocol_mismatch_lines(error);
    if event_type == Some("steer_applied") {
        RuntimeMsg::Agent(AgentMsg::UnreadableSteerApplied {
            run_id: run_id.map(str::to_owned),
            lines,
        })
    } else {
        RuntimeMsg::LogLines(lines)
    }
}

fn protocol_mismatch_lines(error: &crate::protocol::DecodeError) -> Vec<LogLine> {
    vec![LogLine::new(LogKind::Error, error.to_string())]
}

fn is_replayed_event(
    replayed: Option<bool>,
    run_id: Option<&str>,
    history_pending: bool,
    active_run_id: Option<&str>,
) -> bool {
    replayed.unwrap_or_else(|| history_pending && (run_id.is_none() || active_run_id != run_id))
}

#[cfg(test)]
pub(crate) fn parse_runtime_output(raw: &str) -> RuntimeMsg {
    parse_runtime_output_with_history(raw, false, None)
}

pub(crate) fn parse_runtime_output_with_history(
    raw: &str,
    history_pending: bool,
    active_run_id: Option<&str>,
) -> RuntimeMsg {
    let trimmed = raw.trim_end();
    if trimmed.is_empty() {
        return RuntimeMsg::Ignored;
    }

    if let Some(line) = parse_runtime_log_line(trimmed) {
        return RuntimeMsg::LogLines(vec![line]);
    }

    if trimmed.starts_with("[runtime]") {
        return RuntimeMsg::LogLines(vec![LogLine::new(LogKind::Runtime, trimmed.to_string())]);
    }

    let parsed: Result<Value, _> = serde_json::from_str(trimmed);
    let value = match parsed {
        Ok(value) => value,
        Err(_) => {
            return RuntimeMsg::LogLines(vec![LogLine::new(LogKind::Runtime, trimmed.to_string())]);
        }
    };

    if let Some(output) = typed_output(value, history_pending, active_run_id) {
        return output;
    }

    RuntimeMsg::LogLines(vec![LogLine::new(LogKind::Runtime, trimmed.to_string())])
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tool_render_tests;

/// Test inputs in this crate often omit protocol fields the renderer never
/// reads (`seq`, timestamps, ids). The parser decodes strictly, so tests
/// complete those fields before parsing; contract tests live in
/// `crate::protocol::tests` and call the parser directly.
#[cfg(test)]
pub(crate) mod test_support;
