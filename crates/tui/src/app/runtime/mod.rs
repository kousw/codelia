pub(crate) mod client;
pub(crate) mod host;
pub(crate) mod launch;
pub(crate) mod parser;
mod reaper;

pub(crate) use client::*;
#[cfg(test)]
pub(crate) use parser::parse_runtime_output;
pub(crate) use parser::{
    format_metrics_diagnostic_lines, format_summary_diagnostic_lines,
    parse_runtime_output_with_history, AgentMsg, ClientToolCancel, ClientToolMsg,
    ClientToolRejection, ClientToolRequest, CompactionPhase, GoalNotification,
    PermissionPreviewUpdate, PermissionReadyUpdate, ReplayProgressEvent, RpcResponse,
    RunControlMsg, RunErrorPresentation, RuntimeMsg, ServerUiMsg, ToolCallResultUpdate,
    UiConfirmRequest, UiPickRequest, UiPromptRequest,
};
