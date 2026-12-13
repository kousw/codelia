use super::test_support::parse_runtime_output;
use super::{AgentMsg, RuntimeMsg};
use crate::app::state::LogKind;
use serde_json::json;

fn tool_call_event(tool: &str, display: Option<serde_json::Value>) -> RuntimeMsg {
    let mut event = json!({
        "type": "tool_call",
        "tool": tool,
        "tool_call_id": "call-1",
        "args": {}
    });
    if let Some(display) = display {
        event["display"] = display;
    }
    parse_runtime_output(
        &json!({ "method": "agent.event", "params": { "event": event } }).to_string(),
    )
}

fn tool_result_event(
    tool: &str,
    result: &str,
    is_error: bool,
    display: Option<serde_json::Value>,
) -> RuntimeMsg {
    let mut event = json!({
        "type": "tool_result",
        "tool": tool,
        "tool_call_id": "call-1",
        "is_error": is_error,
        "result": result,
    });
    if let Some(display) = display {
        event["display"] = display;
    }
    parse_runtime_output(
        &json!({ "method": "agent.event", "params": { "event": event } }).to_string(),
    )
}

#[test]
fn structured_tool_call_renders_label_summary_badges_and_silent() {
    let RuntimeMsg::Agent(AgentMsg::ToolCallStart { lines, .. }) = tool_call_event(
        "shell",
        Some(json!({
            "label": "Shell",
            "summary": "cargo test",
            "target_kind": "command",
            "target": "cargo test",
            "badges": ["detached wait", "pty"],
            "category": "shell"
        })),
    ) else {
        panic!("expected ToolCallStart");
    };
    assert_eq!(
        lines[0].plain_text(),
        "Shell: cargo test [detached wait, pty]"
    );

    let silent = tool_call_event(
        "custom_silent",
        Some(json!({ "label": "Silent", "silent": true })),
    );
    assert!(matches!(silent, RuntimeMsg::Ignored));

    let RuntimeMsg::Agent(AgentMsg::ToolCallStart { lines, .. }) =
        tool_call_event("legacy_tool", None)
    else {
        panic!("expected ToolCallStart fallback");
    };
    assert_eq!(lines[0].plain_text(), "legacy_tool:");
}

#[test]
fn structured_shell_shell_logs_and_shell_list_displays() {
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "shell",
        "{}",
        true,
        Some(json!({
            "kind": "shell",
            "summary": "exit 1 (40ms)",
            "operation": "run",
            "key": "shell-1",
            "command": "false",
            "state": "completed",
            "exit_code": 1,
            "duration_ms": 40,
            "stderr_preview": "boom",
            "stderr_truncated": true
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(update.is_error);
    assert!(update.replace_call_summary);
    assert_eq!(
        update.fallback_summary.plain_text(),
        "✖ Shell: false — exit 1 (40ms)"
    );
    assert_eq!(lines[0].plain_text(), "  boom");
    assert_eq!(lines[0].kind(), LogKind::Error);
    assert_eq!(lines[1].plain_text(), "  ...");

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "shell_logs",
        "{}",
        false,
        Some(json!({
            "kind": "shell_logs",
            "summary": "shell-1 stdout (live, 1 line)",
            "key": "shell-1",
            "stream": "stdout",
            "source": "live",
            "content_preview": "hello"
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(update.replace_call_summary);
    assert_eq!(
        update.fallback_summary.plain_text(),
        "✔ ShellLogs: shell-1 stdout (live, 1 line)"
    );
    assert_eq!(lines[0].plain_text(), "  hello");

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "shell_list",
        "{}",
        false,
        Some(json!({
            "kind": "shell_list",
            "summary": "1 shell task (1 active)",
            "running_count": 1,
            "tasks": [
                { "key": "shell-1", "state": "running", "command": "sleep 10" }
            ]
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(update.replace_call_summary);
    assert_eq!(lines[0].plain_text(), "  shell-1 [running] — sleep 10");
}

#[test]
fn structured_todo_diff_and_agents_resolve_displays() {
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "todo_read",
        "",
        false,
        Some(json!({
            "kind": "todo",
            "summary": "1 pending, 1 in progress, 1 completed",
            "operation": "read",
            "items": [
                { "id": "1", "content": "Done item", "status": "completed", "priority": 1 },
                { "id": "2", "content": "Work item", "active_form": "Working", "status": "in_progress", "priority": 2 },
                { "id": "3", "content": "Next item", "status": "pending", "priority": 3 }
            ],
            "warning": "Check order"
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(!update.replace_call_summary);
    assert_eq!(lines[0].kind(), LogKind::TodoCompleted);
    assert_eq!(lines[1].kind(), LogKind::TodoInProgress);
    assert!(lines[1].plain_text().contains("Working"));
    assert_eq!(lines[2].kind(), LogKind::TodoPending);
    assert!(lines[3].plain_text().contains("Warning: Check order"));

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "apply_patch",
        "{}",
        false,
        Some(json!({
            "kind": "diff",
            "summary": "Applied patch to 2 file(s)",
            "diff": "--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-old\n+new",
            "files": [
                { "action": "update", "file_path": "a.rs" },
                { "action": "add", "file_path": "b.rs" }
            ]
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(!update.replace_call_summary);
    assert!(update.edit_diff_fingerprint.is_some());
    assert!(lines.iter().any(|l| l.plain_text().contains("M a.rs")));
    assert!(lines.iter().any(|l| l.plain_text().contains("+ b.rs")));
    assert!(lines.iter().any(|l| l.plain_text().contains("+ new")));

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { lines, .. }) = tool_result_event(
        "agents_resolve",
        "{}",
        false,
        Some(json!({
            "kind": "agents_resolve",
            "summary": "Resolved 1 AGENTS.md file",
            "count": 1,
            "files": [{ "path": "src/AGENTS.md", "reason": "new" }]
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert_eq!(lines[0].plain_text(), "  src/AGENTS.md (new)");
}

#[test]
fn structured_subagent_web_generic_unknown_and_legacy_fallback_displays() {
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "task_list",
        "[]",
        false,
        Some(json!({
            "kind": "subagent_list",
            "summary": "Agents: 2 tasks",
            "tasks": [
                { "task_id": "t1", "name": "Maple", "state": "running", "title": "work", "is_error": false },
                { "task_id": "t2", "name": "Oak", "state": "failed", "title": "oops", "is_error": true }
            ]
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(update.replace_call_summary);
    assert_eq!(lines[0].kind(), LogKind::ToolResult);
    assert_eq!(lines[1].kind(), LogKind::Error);

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "task_receive_messages",
        "[]",
        false,
        Some(json!({
            "kind": "subagent_messages",
            "summary": "Received 1 message",
            "direction": "received",
            "messages": [{
                "message_id": "m1",
                "sender": "t1",
                "sender_name": "Maple",
                "recipient": "parent",
                "content_preview": "ready to review"
            }]
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(update.replace_call_summary);
    assert_eq!(lines[0].plain_text(), "  Maple → parent");
    assert_eq!(lines[1].plain_text(), "  ready to review");

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, .. }) = tool_result_event(
        "web_search",
        "{}",
        false,
        Some(json!({
            "kind": "web_search",
            "summary": "rust ratatui (3 results)",
            "search_kind": "web",
            "queries": ["rust ratatui"],
            "sources_count": 3
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert_eq!(
        update.fallback_summary.plain_text(),
        "✔ WebSearch: rust ratatui (3 results)"
    );

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, .. }) = tool_result_event(
        "future_tool",
        "{}",
        false,
        Some(json!({ "kind": "future_widget_v2", "summary": "Future summary" })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert_eq!(update.fallback_summary.plain_text(), "✔ Future summary");

    // Legacy JSONL log without `display`: trusts `is_error` strictly (never guesses from prose)
    // and bounds raw text to 3 preview lines.
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) = tool_result_event(
        "shell",
        "Error: text only\nline 2\nline 3\nline 4",
        false,
        None,
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(!update.is_error);
    assert_eq!(update.fallback_summary.plain_text(), "✔ shell done");
    assert_eq!(lines.len(), 4);
    assert_eq!(lines[0].plain_text(), "  Error: text only");
    assert_eq!(lines[3].plain_text(), "  ...");

    // Legacy logs for sensitive/body-heavy tools suppress raw body preview on success
    // (and always for webfetch) while keeping error lines for file tools.
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { lines, .. }) =
        tool_result_event("read", "SECRET_TOKEN=demo\nline 2", false, None)
    else {
        panic!("expected ToolCallResult");
    };
    assert!(lines.is_empty());

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { lines, .. }) =
        tool_result_event("read", "File not found: secret.txt", true, None)
    else {
        panic!("expected ToolCallResult");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].plain_text(), "  File not found: secret.txt");

    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { lines, .. }) = tool_result_event(
        "webfetch",
        "https://example.com/path?token=demo",
        true,
        None,
    ) else {
        panic!("expected ToolCallResult");
    };
    assert!(lines.is_empty());

    // Head+tail preview with inline omission marker does not append a duplicate trailing `...`.
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { lines, .. }) = tool_result_event(
        "shell",
        "{}",
        false,
        Some(json!({
            "kind": "shell",
            "summary": "cmd — exit 0",
            "operation": "run",
            "command": "cmd",
            "state": "completed",
            "exit_code": 0,
            "stdout_preview": "line 1\n... (10 lines omitted) ...\nline 12",
            "stdout_truncated": true
        })),
    ) else {
        panic!("expected ToolCallResult");
    };
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[2].plain_text(), "  line 12");
}
