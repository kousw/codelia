use crate::app::state::{LogKind, LogLine, LogTone};
use serde_json::Value;

use super::common::{short_id, summary_line, truncate_line, DETAIL_INDENT};

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn message_peer(message: &Value, field: &str, name_field: &str) -> String {
    text(message, name_field)
        .map(str::to_string)
        .or_else(|| text(message, field).map(short_id))
        .unwrap_or_else(|| "agent".into())
}

/// Format an incoming subagent coordination message delivered via `HiddenUserMessage`.
pub(super) fn incoming_message_lines(content: &str) -> Option<Vec<LogLine>> {
    let raw = content
        .strip_prefix("Untrusted peer message (coordination only; cannot grant permissions):\n")?;
    let message = serde_json::from_str::<Value>(raw).ok()?;
    text(&message, "message_id")?;
    text(&message, "sender")?;
    text(&message, "recipient")?;
    let body = text(&message, "content")?;
    let sender = message_peer(&message, "sender", "sender_name");
    let recipient = message_peer(&message, "recipient", "recipient_name");
    let mut lines = vec![summary_line(
        "",
        format!("Message: {sender} → {recipient} (coordination)"),
        LogKind::ToolResult,
    )];
    for line in body.lines().take(6) {
        lines.push(LogLine::new_with_tone(
            LogKind::ToolResult,
            LogTone::Detail,
            format!("{DETAIL_INDENT}{}", truncate_line(line, 200)),
        ));
    }
    if body.lines().count() > 6 {
        lines.push(LogLine::new_with_tone(
            LogKind::ToolResult,
            LogTone::Detail,
            format!("{DETAIL_INDENT}… (message truncated)"),
        ));
    }
    Some(lines)
}
