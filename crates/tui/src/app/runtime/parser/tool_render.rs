//! Pure presentation of structured `ToolCallDisplay` and `ToolResultDisplay`
//! wire payloads for the TUI transcript.
//!
//! TUI single-line scrollback replacement policy (`replace_call_summary`):
//! - `Shell` / `ShellLogs` / `ShellList` / `Subagent*` / `WebSearch` / `Webfetch`
//!   replace the pending `tool_call` line with the richer result summary.
//! - `PermissionDenied` respects `preserve_call_summary` (defaulting to keep the
//!   call target visible; `shell` review-evidence holds replace it).
//! - `Diff` / `Todo` / `AgentsResolve` / `Generic` / `Unknown` / legacy `None`
//!   keep the pending `tool_call` line with a status icon and append details below.

use crate::app::state::{LogKind, LogLine, LogSpan, LogTone};
use crate::protocol::{
    ToolCallDisplay, ToolDisplayPatchFileAction, ToolDisplayTodoStatus, ToolResultDisplay,
    ToolResultDisplayAgentsResolve, ToolResultDisplayDiff, ToolResultDisplayGeneric,
    ToolResultDisplayPermissionDenied, ToolResultDisplayShell, ToolResultDisplayShellList,
    ToolResultDisplayShellLogs, ToolResultDisplaySubagent, ToolResultDisplaySubagentList,
    ToolResultDisplaySubagentMessages, ToolResultDisplayTodo, ToolResultDisplayWebSearch,
    ToolResultDisplayWebSearchSearchKind, ToolResultDisplayWebfetch,
};
use serde_json::Value;

use super::common::{
    detail_line, relative_or_basename, short_id, split_lines, summary_line, truncate_line,
    DETAIL_INDENT,
};
use super::diff::{
    language_from_path, limited_edit_diff_lines_with_hint, normalize_diff_fingerprint,
    normalize_language_hint, MAX_DIFF_LINES,
};

const FALLBACK_PREVIEW_LINES: usize = 3;
const MAX_LINE_CHARS: usize = 200;

pub(super) struct RenderedToolResult {
    pub(super) lines: Vec<LogLine>,
    pub(super) replace_call_summary: bool,
    pub(super) edit_diff_fingerprint: Option<String>,
}

impl RenderedToolResult {
    fn new(lines: Vec<LogLine>, replace_call_summary: bool) -> Self {
        Self {
            lines,
            replace_call_summary,
            edit_diff_fingerprint: None,
        }
    }

    fn with_diff_fingerprint(mut self, fingerprint: Option<String>) -> Self {
        self.edit_diff_fingerprint = fingerprint;
        self
    }
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

/// Keeps leading indentation intact (e.g. `git status --short` or unified diff lines).
fn non_empty_raw(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.trim().is_empty())
}

fn push_detail(lines: &mut Vec<LogLine>, kind: LogKind, text: &str) {
    lines.push(detail_line(
        kind,
        format!("{DETAIL_INDENT}{}", truncate_line(text, MAX_LINE_CHARS)),
    ));
}

fn has_inline_omission_marker(lines: &[String]) -> bool {
    lines.iter().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("... (") && trimmed.ends_with("omitted) ...")
    })
}

fn push_preview_lines(lines: &mut Vec<LogLine>, text: &str, kind: LogKind, truncated: bool) {
    let preview = split_lines(text);
    let inline_omitted = has_inline_omission_marker(&preview);
    for line in &preview {
        push_detail(lines, kind, line);
    }
    if truncated && !inline_omitted {
        push_detail(lines, kind, "...");
    }
}

pub(super) fn render_tool_call(tool: &str, display: Option<&ToolCallDisplay>) -> LogLine {
    let Some(display) = display else {
        return LogLine::new_with_spans(vec![LogSpan::new(
            LogKind::ToolCall,
            LogTone::Summary,
            format!("{tool}:"),
        )]);
    };
    let mut spans = vec![LogSpan::new(
        LogKind::ToolCall,
        LogTone::Summary,
        format!("{}:", display.label),
    )];
    let mut tail_parts: Vec<String> = Vec::new();
    if let Some(detail) = non_empty(display.summary.as_deref().or(display.target.as_deref())) {
        tail_parts.push(truncate_line(detail, MAX_LINE_CHARS));
    }
    if let Some(badges) = display.badges.as_deref().filter(|items| !items.is_empty()) {
        tail_parts.push(format!("[{}]", badges.join(", ")));
    }
    if !tail_parts.is_empty() {
        spans.push(LogSpan::new(LogKind::ToolCall, LogTone::Summary, " "));
        spans.push(LogSpan::new(
            LogKind::Assistant,
            LogTone::Summary,
            tail_parts.join(" "),
        ));
    }
    LogLine::new_with_spans(spans)
}

pub(super) fn render_tool_result(
    tool: &str,
    display: Option<&ToolResultDisplay>,
    raw_result: &str,
    is_error: bool,
) -> RenderedToolResult {
    let icon = if is_error { "✖" } else { "✔" };
    let kind = if is_error {
        LogKind::Error
    } else {
        LogKind::ToolResult
    };
    match display {
        Some(ToolResultDisplay::Shell(data)) => render_shell(data, icon, kind, is_error),
        Some(ToolResultDisplay::ShellLogs(data)) => render_shell_logs(data, icon, kind),
        Some(ToolResultDisplay::ShellList(data)) => render_shell_list(data, icon, kind),
        Some(ToolResultDisplay::PermissionDenied(data)) => render_permission_denied(data),
        Some(ToolResultDisplay::Diff(data)) => render_diff(data, icon, kind),
        Some(ToolResultDisplay::Todo(data)) => render_todo(data, icon, kind),
        Some(ToolResultDisplay::Subagent(data)) => render_subagent(data, icon, kind),
        Some(ToolResultDisplay::SubagentList(data)) => render_subagent_list(data, icon, kind),
        Some(ToolResultDisplay::SubagentMessages(data)) => {
            render_subagent_messages(data, icon, kind)
        }
        Some(ToolResultDisplay::WebSearch(data)) => render_web_search(data, icon, kind),
        Some(ToolResultDisplay::Webfetch(data)) => render_webfetch(data, icon, kind),
        Some(ToolResultDisplay::AgentsResolve(data)) => render_agents_resolve(data, icon, kind),
        Some(ToolResultDisplay::Generic(data)) => render_generic(tool, data, icon, kind, is_error),
        Some(ToolResultDisplay::Unknown(value)) => render_unknown(tool, value, icon, kind),
        None => render_legacy_fallback(tool, raw_result, icon, kind, is_error),
    }
}

fn render_shell(
    data: &ToolResultDisplayShell,
    icon: &str,
    kind: LogKind,
    is_error: bool,
) -> RenderedToolResult {
    let header = match non_empty(data.command.as_deref().or(data.key.as_deref())) {
        Some(subject) => format!("Shell: {} — {}", truncate_line(subject, 120), data.summary),
        None => format!("Shell: {}", data.summary),
    };
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&header, MAX_LINE_CHARS),
        kind,
    )];
    if let Some(failure) = non_empty(data.failure_message.as_deref()) {
        push_detail(&mut lines, LogKind::Error, failure);
    }
    if let Some(stdout) = non_empty_raw(data.stdout_preview.as_deref()) {
        push_preview_lines(
            &mut lines,
            stdout,
            LogKind::Shell,
            data.stdout_truncated == Some(true),
        );
    }
    if let Some(stderr) = non_empty_raw(data.stderr_preview.as_deref()) {
        let stderr_kind = if is_error {
            LogKind::Error
        } else {
            LogKind::Shell
        };
        push_preview_lines(
            &mut lines,
            stderr,
            stderr_kind,
            data.stderr_truncated == Some(true),
        );
    }
    RenderedToolResult::new(lines, true)
}

fn render_shell_logs(
    data: &ToolResultDisplayShellLogs,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&format!("ShellLogs: {}", data.summary), MAX_LINE_CHARS),
        kind,
    )];
    if let Some(preview) = non_empty_raw(data.content_preview.as_deref()) {
        push_preview_lines(
            &mut lines,
            preview,
            LogKind::Shell,
            data.truncated == Some(true),
        );
    }
    RenderedToolResult::new(lines, true)
}

fn render_shell_list(
    data: &ToolResultDisplayShellList,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&format!("ShellList: {}", data.summary), MAX_LINE_CHARS),
        kind,
    )];
    for task in &data.tasks {
        let mut entry = format!("{} [{}]", task.key, task.state.as_str());
        if let Some(command) = non_empty(task.command.as_deref()) {
            entry.push_str(" — ");
            entry.push_str(command);
        }
        let item_kind = if matches!(task.state.as_str(), "failed" | "cancelled") {
            LogKind::Error
        } else {
            LogKind::Shell
        };
        push_detail(&mut lines, item_kind, &entry);
    }
    if data.truncated == Some(true) {
        push_detail(&mut lines, kind, "...");
    }
    RenderedToolResult::new(lines, true)
}

fn render_permission_denied(data: &ToolResultDisplayPermissionDenied) -> RenderedToolResult {
    let summary = data.summary.trim();
    let mut lines = vec![summary_line(
        "✖",
        truncate_line(summary, MAX_LINE_CHARS),
        LogKind::Error,
    )];
    let preserve = data.preserve_call_summary == Some(true);
    let reason = non_empty(data.reason.as_deref());
    if preserve {
        let detail = match reason {
            Some(reason) if !summary.is_empty() && !reason.eq_ignore_ascii_case(summary) => {
                format!("{summary}: {reason}")
            }
            Some(reason) => reason.to_string(),
            None => summary.to_string(),
        };
        if !detail.is_empty() {
            push_detail(&mut lines, LogKind::Error, &detail);
        }
    } else if let Some(reason) = reason {
        push_detail(&mut lines, LogKind::Error, reason);
    }
    RenderedToolResult::new(lines, !preserve)
}

fn render_diff(data: &ToolResultDisplayDiff, icon: &str, kind: LogKind) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&data.summary, MAX_LINE_CHARS),
        kind,
    )];
    if let Some(files) = data.files.as_deref().filter(|items| items.len() > 1) {
        for file in files {
            let marker = match file.action {
                ToolDisplayPatchFileAction::Add => "+",
                ToolDisplayPatchFileAction::Delete => "-",
                ToolDisplayPatchFileAction::Update => "M",
                ToolDisplayPatchFileAction::Move => "R",
                ToolDisplayPatchFileAction::Unknown(_) => "•",
            };
            let path = relative_or_basename(&file.file_path);
            let label = match file.move_to.as_deref() {
                Some(dest) => format!("{marker} {path} -> {}", relative_or_basename(dest)),
                None => format!("{marker} {path}"),
            };
            push_detail(&mut lines, kind, &label);
        }
    }
    let fingerprint = data.diff.as_deref().and_then(normalize_diff_fingerprint);
    if let Some(diff_text) = non_empty_raw(data.diff.as_deref()) {
        let fallback_language = data
            .language
            .as_deref()
            .and_then(normalize_language_hint)
            .or_else(|| data.file_path.as_deref().and_then(language_from_path));
        let (diff_lines, clipped) = limited_edit_diff_lines_with_hint(
            diff_text,
            MAX_DIFF_LINES,
            fallback_language.as_deref(),
        );
        lines.extend(diff_lines);
        if clipped || data.truncated == Some(true) {
            push_detail(&mut lines, LogKind::Status, "... (diff truncated)");
        }
    }
    RenderedToolResult::new(lines, false).with_diff_fingerprint(fingerprint)
}

fn render_todo(data: &ToolResultDisplayTodo, icon: &str, kind: LogKind) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&format!("TODO: {}", data.summary), MAX_LINE_CHARS),
        kind,
    )];
    if let Some(error_detail) = non_empty(data.error_detail.as_deref()) {
        push_detail(&mut lines, LogKind::Error, error_detail);
    }
    if let Some(items) = data.items.as_deref() {
        for item in items {
            let (symbol, item_kind) = match item.status {
                ToolDisplayTodoStatus::Pending => ("[ ]", LogKind::TodoPending),
                ToolDisplayTodoStatus::InProgress => ("[>]", LogKind::TodoInProgress),
                ToolDisplayTodoStatus::Completed => ("[x]", LogKind::TodoCompleted),
                ToolDisplayTodoStatus::Unknown(_) => ("[?]", LogKind::TodoPending),
            };
            let text = if item.status == ToolDisplayTodoStatus::InProgress {
                item.active_form.as_deref().unwrap_or(&item.content)
            } else {
                &item.content
            };
            push_detail(
                &mut lines,
                item_kind,
                &format!(
                    "{symbol} [{}] (p{}) {}",
                    item.id,
                    item.priority,
                    truncate_line(text, 160)
                ),
            );
        }
    }
    if let Some(warning) = non_empty(data.warning.as_deref()) {
        push_detail(&mut lines, LogKind::Status, &format!("Warning: {warning}"));
    }
    RenderedToolResult::new(lines, false)
}

fn render_subagent(
    data: &ToolResultDisplaySubagent,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&format!("Agent: {}", data.summary), MAX_LINE_CHARS),
        kind,
    )];
    if let Some(title) = non_empty(data.title.as_deref()) {
        push_detail(&mut lines, LogKind::ToolResult, title);
    }
    if let Some(failure) = non_empty(data.failure_message.as_deref()) {
        push_detail(&mut lines, LogKind::Error, failure);
    }
    if let Some(preview) = non_empty_raw(data.result_preview.as_deref()) {
        push_preview_lines(
            &mut lines,
            preview,
            LogKind::ToolResult,
            data.result_truncated == Some(true),
        );
    }
    RenderedToolResult::new(lines, true)
}

fn render_subagent_list(
    data: &ToolResultDisplaySubagentList,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&data.summary, MAX_LINE_CHARS),
        kind,
    )];
    for item in &data.tasks {
        let name = item
            .name
            .as_deref()
            .map(str::to_string)
            .unwrap_or_else(|| short_id(&item.task_id));
        let mut entry = format!("{name} — {}", item.state.as_str());
        if let Some(title) = non_empty(item.title.as_deref()) {
            entry.push_str(": ");
            entry.push_str(title);
        }
        let item_kind = if item.is_error {
            LogKind::Error
        } else {
            LogKind::ToolResult
        };
        push_detail(&mut lines, item_kind, &entry);
    }
    RenderedToolResult::new(lines, true)
}

fn render_subagent_messages(
    data: &ToolResultDisplaySubagentMessages,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&data.summary, MAX_LINE_CHARS),
        kind,
    )];
    for message in &data.messages {
        let sender = message
            .sender_name
            .as_deref()
            .map(str::to_string)
            .unwrap_or_else(|| short_id(&message.sender));
        let recipient = message
            .recipient_name
            .as_deref()
            .map(str::to_string)
            .unwrap_or_else(|| short_id(&message.recipient));
        push_detail(&mut lines, kind, &format!("{sender} → {recipient}"));
        push_preview_lines(
            &mut lines,
            &message.content_preview,
            kind,
            message.truncated == Some(true),
        );
    }
    RenderedToolResult::new(lines, true)
}

fn render_web_search(
    data: &ToolResultDisplayWebSearch,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let label = match data.search_kind {
        ToolResultDisplayWebSearchSearchKind::X => "XSearch",
        ToolResultDisplayWebSearchSearchKind::Web
        | ToolResultDisplayWebSearchSearchKind::Unknown(_) => "WebSearch",
    };
    RenderedToolResult::new(
        vec![summary_line(
            icon,
            truncate_line(&format!("{label}: {}", data.summary), MAX_LINE_CHARS),
            kind,
        )],
        true,
    )
}

fn render_webfetch(
    data: &ToolResultDisplayWebfetch,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&format!("WebFetch: {}", data.summary), MAX_LINE_CHARS),
        kind,
    )];
    if let Some(title) = non_empty(data.title.as_deref()) {
        push_detail(&mut lines, LogKind::ToolResult, title);
    }
    RenderedToolResult::new(lines, true)
}

fn render_agents_resolve(
    data: &ToolResultDisplayAgentsResolve,
    icon: &str,
    kind: LogKind,
) -> RenderedToolResult {
    let mut lines = vec![summary_line(
        icon,
        truncate_line(&format!("AgentsResolve: {}", data.summary), MAX_LINE_CHARS),
        kind,
    )];
    if let Some(error) = non_empty(data.error_message.as_deref()) {
        push_detail(&mut lines, LogKind::Error, error);
    } else {
        for file in &data.files {
            push_detail(
                &mut lines,
                LogKind::ToolResult,
                &format!("{} ({})", relative_or_basename(&file.path), file.reason),
            );
        }
    }
    RenderedToolResult::new(lines, false)
}

fn render_generic(
    tool: &str,
    data: &ToolResultDisplayGeneric,
    icon: &str,
    kind: LogKind,
    is_error: bool,
) -> RenderedToolResult {
    let summary_text = data.summary.trim();
    let header = if is_error {
        format!("{tool} failed")
    } else {
        truncate_line(summary_text, MAX_LINE_CHARS)
    };
    let mut lines = vec![summary_line(icon, header, kind)];
    if is_error && !summary_text.is_empty() {
        push_detail(&mut lines, LogKind::Error, summary_text);
    }
    if let Some(details) = data.detail_lines.as_deref() {
        for line in details {
            push_detail(&mut lines, kind, line);
        }
        if data.truncated == Some(true) && !has_inline_omission_marker(details) {
            push_detail(&mut lines, kind, "...");
        }
    }
    RenderedToolResult::new(lines, false)
}

fn render_unknown(tool: &str, value: &Value, icon: &str, kind: LogKind) -> RenderedToolResult {
    let summary = non_empty(value.get("summary").and_then(Value::as_str))
        .map(|s| truncate_line(s, MAX_LINE_CHARS))
        .unwrap_or_else(|| format!("{tool} result"));
    RenderedToolResult::new(vec![summary_line(icon, summary, kind)], false)
}

/// Suppresses raw body preview on legacy logs where the pre-`display` TUI hid file
/// contents or sanitized URLs (e.g. `read`, `skill_load`, `webfetch`).
fn suppress_legacy_preview(tool: &str, is_error: bool) -> bool {
    if tool == "webfetch" {
        return true;
    }
    !is_error
        && matches!(
            tool,
            "read" | "read_line" | "skill_load" | "attachment_read" | "view_image"
        )
}

/// Minimal fallback for legacy JSONL logs recorded before structured `display`.
fn render_legacy_fallback(
    tool: &str,
    raw_result: &str,
    icon: &str,
    kind: LogKind,
    is_error: bool,
) -> RenderedToolResult {
    let header = if is_error {
        format!("{tool} failed")
    } else {
        format!("{tool} done")
    };
    let mut lines = vec![summary_line(icon, header, kind)];
    if suppress_legacy_preview(tool, is_error) {
        return RenderedToolResult::new(lines, false);
    }
    let non_empty_lines: Vec<String> = split_lines(raw_result)
        .into_iter()
        .filter(|line| !line.trim().is_empty())
        .collect();
    for line in non_empty_lines.iter().take(FALLBACK_PREVIEW_LINES) {
        push_detail(&mut lines, kind, line);
    }
    if non_empty_lines.len() > FALLBACK_PREVIEW_LINES {
        push_detail(&mut lines, kind, "...");
    }
    RenderedToolResult::new(lines, false)
}
