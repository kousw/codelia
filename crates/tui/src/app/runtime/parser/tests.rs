use super::diff::{
    limited_edit_diff_lines_with_hint, DIFF_ADDED_MARKER_FG, DIFF_NUMBER_FG, DIFF_REMOVED_MARKER_FG,
};

use super::test_support::{parse_runtime_output, parse_runtime_output_with_history};
use super::*;
use serde_json::json;

#[test]
fn stream_events_are_transient_and_replayed_previews_are_ignored() {
    let raw = r#"{"method":"agent.event","params":{"run_id":"run","event":{"type":"text.delta","stream_id":"stream","index":0,"delta":"partial"}}}"#;
    assert!(matches!(
        parse_runtime_output(raw),
        RuntimeMsg::Agent(AgentMsg::StreamDelta(_))
    ));
    assert!(matches!(
        parse_runtime_output_with_history(raw, true, None),
        RuntimeMsg::Ignored
    ));
    assert!(matches!(
        parse_runtime_output_with_history(raw, true, Some("run")),
        RuntimeMsg::Agent(AgentMsg::StreamDelta(_))
    ));
    let replay = raw.replace(
        r#""run_id":"run""#,
        r#""run_id":"run","meta":{"replayed":true}"#,
    );
    assert!(matches!(parse_runtime_output(&replay), RuntimeMsg::Ignored));
}

#[test]
fn live_event_that_breaks_the_contract_shows_one_diagnostic_line() {
    let raw = r#"{"jsonrpc":"2.0","method":"agent.event","params":{"run_id":"run","seq":1,"event":{"type":"text","content":"private text","timestamp":"soon"}}}"#;
    let RuntimeMsg::LogLines(lines) = super::parse_runtime_output(raw) else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    let line = lines[0].plain_text();
    assert_eq!(lines[0].kind(), LogKind::Error);
    assert!(
        line.starts_with("protocol mismatch in agent.event"),
        "{line}"
    );
    assert!(!line.contains("private text"));
}

#[test]
fn unreadable_replayed_history_is_named_in_one_line() {
    // A saved event that breaks the contract (here a text event without
    // a timestamp) is reported, not rendered or dropped.
    let raw = r#"{"jsonrpc":"2.0","method":"agent.event","params":{"run_id":"old","seq":1,"meta":{"replayed":true},"event":{"type":"text","content":"from history"}}}"#;
    for parsed in [
        super::parse_runtime_output(raw),
        super::parse_runtime_output_with_history(
            &raw.replace(r#""meta":{"replayed":true},"#, ""),
            true,
            None,
        ),
    ] {
        let RuntimeMsg::LogLines(lines) = parsed else {
            panic!("expected a saved history diagnostic");
        };
        assert_eq!(lines.len(), 1);
        let line = lines[0].plain_text();
        assert!(line.contains("saved history event") && line.contains("`text`"));
        assert!(!line.contains("from history"));
    }
    // A non-string type cannot be named.
    let odd = raw.replace(r#""type":"text""#, r#""type":7"#);
    let RuntimeMsg::LogLines(lines) = super::parse_runtime_output(&odd) else {
        panic!("expected a saved history diagnostic");
    };
    let line = lines[0].plain_text();
    assert!(line.contains("`unknown`"), "{line}");
}

#[test]
fn unmarked_history_without_a_run_id_is_not_treated_as_live_steer_application() {
    let raw = r#"{"jsonrpc":"2.0","method":"agent.event","params":{"seq":1,"event":{"type":"steer_applied","steer_id":"s1","content":"old","timestamp":1}}}"#;
    let RuntimeMsg::LogLines(lines) = super::parse_runtime_output_with_history(raw, true, None)
    else {
        panic!("unexpected runtime message");
    };
    assert!(lines[0].plain_text().contains("saved history event"));
}

#[test]
fn malformed_dialog_request_is_declined_without_opening_a_dialog() {
    let raw =
        r#"{"jsonrpc":"2.0","id":"ui-3","method":"ui.confirm.request","params":{"title":"Run?"}}"#;
    let RuntimeMsg::ClientTool(ClientToolMsg::RejectMalformed { rejection, lines }) =
        super::parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(
        (rejection.id.as_str(), rejection.method.as_str()),
        ("ui-3", "ui.confirm.request")
    );
    assert_eq!(lines[0].kind(), LogKind::Error);
}

#[test]
fn malformed_client_tool_call_is_rejected_instead_of_waiting_for_timeout() {
    let raw = r#"{"jsonrpc":"2.0","id":"ui-9","method":"client.tool.call","params":{"run_id":"run","name":"tui_open_selector"}}"#;
    let RuntimeMsg::ClientTool(ClientToolMsg::RejectMalformed { rejection, lines }) =
        super::parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(rejection.id, "ui-9");
    assert_eq!(rejection.method, "client.tool.call");
    assert!(
        rejection.message.contains("raw_arguments"),
        "{}",
        rejection.message
    );
    assert_eq!(lines[0].kind(), LogKind::Error);
}

#[test]
fn unknown_event_types_and_methods_keep_the_generic_fallback() {
    let RuntimeMsg::LogLines(lines) = super::parse_runtime_output(
        r#"{"jsonrpc":"2.0","method":"agent.event","params":{"run_id":"run","seq":1,"event":{"type":"plan.update"}}}"#,
    ) else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines[0].plain_text(), "event: plan.update");
    let RuntimeMsg::ClientTool(ClientToolMsg::Cancel(cancel)) = super::parse_runtime_output(
        r#"{"jsonrpc":"2.0","method":"client.tool.cancel","params":{"request_id":"ui-1","run_id":"run","name":"tool","reason":"user"}}"#,
    ) else {
        panic!("unexpected runtime message");
    };
    assert_eq!(cancel.reason, "user");
}

#[test]
fn done_success_displays_only_the_final_answer_live_and_on_replay() {
    for replayed in [false, true] {
        let message = "Completed **successfully**.\n\n- Checked the changes";
        let events = [
            json!({"type":"tool_call", "tool":"done", "tool_call_id":"done-1",
                    "args":{"message":message}}),
            json!({"type":"tool_result", "tool":"done", "tool_call_id":"done-1",
                    "result":"Task complete", "is_error":false}),
        ];
        for event in events {
            let parsed = parse_runtime_output(
                &json!({"method":"agent.event", "params":{
                    "run_id":"run", "meta":{"replayed":replayed}, "event":event
                }})
                .to_string(),
            );
            assert!(matches!(parsed, RuntimeMsg::Ignored));
        }
        let RuntimeMsg::Agent(AgentMsg::Final { lines, content, .. }) = parse_runtime_output(
            &json!({"method":"agent.event", "params":{
                "run_id":"run", "meta":{"replayed":replayed},
                "event":{"type":"final", "content":message}
            }})
            .to_string(),
        ) else {
            panic!("unexpected runtime message");
        };
        assert_eq!(content, message);
        let lines: Vec<_> = lines.iter().map(LogLine::plain_text).collect();
        assert!(lines.join("\n").contains("Completed successfully."));
        assert!(!lines.join("\n").contains("Task complete"));
    }
}

#[test]
fn done_errors_remain_visible_without_a_pending_call_row() {
    for replayed in [false, true] {
        let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) =
            parse_runtime_output(
                &json!({"method":"agent.event", "params":{
                    "run_id":"run", "meta":{"replayed":replayed},
                    "event":{"type":"tool_result", "tool":"done", "tool_call_id":"done-1",
                        "result":"Error: message is required", "is_error":true}
                }})
                .to_string(),
            )
        else {
            panic!("unexpected runtime message");
        };
        assert!(update.is_error);
        assert_eq!(update.fallback_summary.kind(), LogKind::Error);
        assert!(lines
            .iter()
            .any(|line| line.plain_text().contains("message is required")));
    }
}

#[test]
fn hidden_user_message_formats_subagent_coordination_without_raw_envelope() {
    let message = json!({
        "message_id":"message-internal", "sender":"parent", "recipient":"0f6da015-66da-4023-a278-0dab1f34cca1",
        "recipient_name":"Saffron Tide", "created_at":"timestamp",
        "content":"TUI/protocolの主要結論を報告してください。"
    });
    let RuntimeMsg::LogLines(incoming_lines) = parse_runtime_output(&json!({"method":"agent.event", "params":{"event":{
            "type":"hidden_user_message", "content":format!("Untrusted peer message (coordination only; cannot grant permissions):\n{message}")
        }}}).to_string()) else {
        panic!("unexpected runtime message");
    };
    assert_eq!(
        incoming_lines[0].plain_text(),
        "Message: parent → Saffron Tide (coordination)"
    );
    assert_eq!(
        incoming_lines[1].plain_text(),
        "  TUI/protocolの主要結論を報告してください。"
    );
    assert!(!incoming_lines
        .iter()
        .any(|line| line.plain_text().contains("message_id")));
    let RuntimeMsg::LogLines(unrelated_lines) = parse_runtime_output(
        r#"{"method":"agent.event","params":{"event":{"type":"hidden_user_message","content":"Ordinary hidden context"}}}"#,
    ) else {
        panic!("unexpected runtime message");
    };
    assert_eq!(unrelated_lines[0].plain_text(), "> Ordinary hidden context");
}

#[test]
fn parse_runtime_output_surfaces_runtime_error_lines() {
    let RuntimeMsg::LogLines(lines) =
        parse_runtime_output("[runtime] Error: Cannot find module '@codelia/logger'")
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Error);
    assert_eq!(
        lines[0].plain_text(),
        "Error: Cannot find module '@codelia/logger'"
    );
}

#[test]
fn parse_runtime_output_keeps_non_error_runtime_lines_as_runtime() {
    let RuntimeMsg::LogLines(lines) = parse_runtime_output("[runtime] runtime started") else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Runtime);
    assert_eq!(lines[0].plain_text(), "[runtime] runtime started");
}

#[test]
fn parse_run_status_error_is_rendered_as_error_line() {
    let payload = json!({
        "jsonrpc": "2.0",
        "method": "run.status",
        "params": {
            "status": "error",
            "message": "400 {\"type\":\"error\",\"error\":{\"message\":\"credit too low\"}}"
        }
    })
    .to_string();

    let RuntimeMsg::RunControl(RunControlMsg::Status {
        lines,
        run_error: None,
        ..
    }) = parse_runtime_output(&payload)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Error);
    assert!(lines[0].plain_text().contains("runtime status: error -"));
    assert!(lines[0].plain_text().contains("credit too low"));
}

#[test]
fn parse_run_metrics_decodes_rich_telemetry_and_formats_diagnostics() {
    let payload = json!({
        "jsonrpc": "2.0",
        "method": "run.metrics",
        "params": {
            "run_id": "run-1",
            "seq": 2,
            "provider": "openai",
            "model": "gpt-5-mini",
            "request_ts": "2026-02-19T12:00:00.000Z",
            "response_ts": "2026-02-19T12:00:00.321Z",
            "latency_ms": 321,
            "output_tokens_per_second": 93.5,
            "stop_reason": "tool_use",
            "usage": {
                "input_tokens": 100,
                "output_tokens": 30,
                "total_tokens": 130,
                "input_cached_tokens": 40,
                "input_cache_creation_tokens": 0
            },
            "cache": {
                "hit_state": "hit",
                "cache_read_tokens": 40,
                "cache_creation_tokens": 0
            },
            "provider_meta_summary": "transport=ws_mode websocket_mode=on chain_reset=true ws_input_mode=full_regenerated"
        }
    })
    .to_string();
    let RuntimeMsg::RunControl(RunControlMsg::Metrics(metrics)) = parse_runtime_output(&payload)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(metrics.run_id, "run-1");
    assert_eq!(metrics.output_tokens_per_second, Some(93.5));

    let lines = super::format_metrics_diagnostic_lines(&metrics);
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Status);
    let line = lines[0].plain_text();
    assert!(line.contains("diag llm#2 gpt-5-mini"));
    assert!(line.contains("tps=93.5"));
    assert!(line.contains("cache=hit read=40 (40.0%) create=0"));
    assert!(line.contains("meta=transport=ws_mode websocket_mode=on"));
    assert!(line.contains("ws_input_mode=full_regenerated"));

    let mut unknown_metrics = metrics;
    if let Some(cache) = unknown_metrics.cache.as_mut() {
        cache.hit_state = crate::protocol::CacheHitState::Unknown;
        cache.cache_read_tokens = 0;
        cache.cache_read_ratio = None;
    }
    let unknown_line = super::format_metrics_diagnostic_lines(&unknown_metrics)[0].plain_text();
    assert!(unknown_line.contains("cache=unknown read=0 (-) create=0"));
}

#[test]
fn parse_run_metrics_accepts_nullable_or_negative_tps_without_transcript_lines() {
    for (rate, expected) in [
        (json!(42.25), Some(42.25)),
        (json!(null), None),
        (json!(-1), Some(-1.0)),
    ] {
        let payload = json!({
            "method": "run.metrics", "params": {
                "run_id": "run-1", "seq": 2, "output_tokens_per_second": rate
            }
        })
        .to_string();
        let RuntimeMsg::RunControl(RunControlMsg::Metrics(metrics)) =
            parse_runtime_output(&payload)
        else {
            panic!("unexpected runtime message");
        };
        assert_eq!(metrics.run_id, "run-1");
        assert_eq!(metrics.output_tokens_per_second, expected);
    }
}

#[test]
fn parse_run_summary_decodes_exact_cache_counts_and_formats_diagnostics() {
    let summary_obj = json!({
        "total_calls": 3,
        "total_tokens": 300,
        "total_input_tokens": 210,
        "total_output_tokens": 90,
        "total_output_reasoning_tokens": 0,
        "total_cached_input_tokens": 50,
        "total_cache_creation_tokens": 10,
        "total_input_image_tokens": 0,
        "cache_hit_calls": 1,
        "cache_miss_calls": 2,
        "cache_unknown_calls": 0,
        "total_cost_usd": 0.0125,
        "retry_count": 0,
        "retry_wait_ms": 0,
        "tool_calls": 2,
        "tool_errors": 0,
        "tool_exec_ms": 100,
        "tool_approval_wait_ms": 0,
        "compaction_count": 0,
        "compaction_duration_ms": 0,
        "by_model": {}
    });
    let payload = json!({
        "jsonrpc": "2.0",
        "method": "run.summary",
        "params": {
            "run_id": "run-1",
            "duration_ms": 1500,
            "run": summary_obj,
            "session": summary_obj
        }
    })
    .to_string();
    let RuntimeMsg::RunControl(RunControlMsg::Summary(summary)) = parse_runtime_output(&payload)
    else {
        panic!("unexpected runtime message");
    };
    let lines = super::format_summary_diagnostic_lines(&summary);
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Status);
    let line = lines[0].plain_text();
    assert!(line.contains("diag run total (cumulative)"));
    assert!(line.contains("calls=3"));
    assert!(line.contains("cache(read/create)=50/10 (23.8%)"));
    assert!(line.contains("calls(hit/miss/unknown)=1/2/0"));
    assert!(line.contains("cost=$0.0125"));
}

#[test]
fn parse_compaction_start_event_as_running_line() {
    let payload = json!({
        "jsonrpc": "2.0",
        "method": "agent.event",
        "params": {
            "event": {
                "type": "compaction_start",
                "timestamp": 123
            }
        }
    })
    .to_string();
    let RuntimeMsg::Agent(AgentMsg::Compaction {
        lines,
        phase: super::CompactionPhase::Started,
        ..
    }) = parse_runtime_output(&payload)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Compaction);
    assert_eq!(lines[0].plain_text(), "Compaction: running");
}

#[test]
fn parse_llm_retry_event_as_visible_status_line() {
    let payload = json!({
        "jsonrpc": "2.0",
        "method": "agent.event",
        "params": {
            "event": {
                "type": "llm.retry",
                "provider": "moonshot",
                "failure_kind": "rate_limit",
                "next_attempt": 2,
                "max_attempts": 3,
                "delay_ms": 12_000,
                "delay_source": "provider-body",
                "status": 429
            }
        }
    })
    .to_string();
    let RuntimeMsg::Agent(AgentMsg::StreamReset { lines, .. }) = parse_runtime_output(&payload)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Status);
    assert_eq!(
        lines[0].plain_text(),
        "LLM retry: moonshot rate_limit in 12s (2/3)"
    );

    let replayed_payload = json!({
        "jsonrpc": "2.0",
        "method": "agent.event",
        "params": {
            "meta": { "replayed": true },
            "event": {
                "type": "llm.retry",
                "provider": "moonshot",
                "failure_kind": "rate_limit",
                "next_attempt": 2,
                "max_attempts": 3,
                "delay_ms": 12_000,
                "delay_source": "provider-body",
                "status": 429
            }
        }
    })
    .to_string();
    let RuntimeMsg::LogLines(replayed_lines) = parse_runtime_output(&replayed_payload) else {
        panic!("expected replayed llm.retry to parse as LogLines");
    };
    assert_eq!(replayed_lines.len(), 1);
    assert_eq!(
        replayed_lines[0].plain_text(),
        "LLM retry: moonshot rate_limit in 12s (2/3)"
    );
}

#[test]
fn provider_metadata_status_is_visible_without_assistant_history_or_raw_payloads() {
    for event in [
        json!({"type":"llm.status", "provider":"openai", "kind":"verification", "verification":"trusted_access_for_cyber", "metadata":"opaque-payload"}),
        json!({"type":"llm.status", "provider":"openai", "kind":"buffering", "active":true, "faster_model":"opaque-payload"}),
    ] {
        let RuntimeMsg::LogLines(lines) = parse_runtime_output(
            &json!({"method":"agent.event", "params":{"event":event}}).to_string(),
        ) else {
            panic!("unexpected runtime message");
        };
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].kind(), LogKind::Status);
        assert!(!lines[0].plain_text().contains("opaque-payload"));
    }
    for event in [
        json!({"type":"llm.status", "provider":"openai", "kind":"buffering", "active":false}),
        json!({"type":"llm.status", "provider":"openai", "kind":"verification", "verification":"unknown"}),
        json!({"type":"llm.status", "provider":"anthropic", "kind":"buffering", "active":true}),
    ] {
        let parsed = parse_runtime_output(
            &json!({"method":"agent.event", "params":{"event":event}}).to_string(),
        );
        assert!(matches!(parsed, RuntimeMsg::Ignored));
    }
}

#[test]
fn parse_compaction_complete_event_as_compaction_line() {
    let payload_completed = json!({
        "jsonrpc": "2.0",
        "method": "agent.event",
        "params": {
            "event": {
                "type": "compaction_complete",
                "timestamp": 124,
                "compacted": true
            }
        }
    })
    .to_string();
    let RuntimeMsg::Agent(AgentMsg::Compaction {
        lines,
        phase: super::CompactionPhase::Completed,
        ..
    }) = parse_runtime_output(&payload_completed)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Compaction);
    assert_eq!(
        lines[0].plain_text(),
        "Compaction: completed (compacted=true)"
    );

    let payload_skipped = json!({
        "jsonrpc": "2.0",
        "method": "agent.event",
        "params": {
            "event": {
                "type": "compaction_complete",
                "timestamp": 125,
                "compacted": false
            }
        }
    })
    .to_string();
    let RuntimeMsg::Agent(AgentMsg::Compaction {
        lines,
        phase: super::CompactionPhase::Completed,
        ..
    }) = parse_runtime_output(&payload_skipped)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].kind(), LogKind::Compaction);
    assert_eq!(
        lines[0].plain_text(),
        "Compaction: skipped (compacted=false)"
    );
}

#[test]
fn parse_runtime_output_permission_preview_tracks_tool_call_diff_metadata() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"edit","tool_call_id":"tool-1","diff":"--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-old line\n+new line"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: Some(update),
        ..
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(update.tool_call_id, "tool-1");
    assert!(update.has_diff);
    assert!(!update.truncated);
    let fingerprint = update.diff_fingerprint.expect("diff fingerprint");
    assert!(fingerprint.contains("--- a/demo.txt"));
    assert!(fingerprint.contains("+new line"));
}

#[test]
fn parse_runtime_output_edit_tool_result_tracks_diff_metadata_by_tool_call() {
    let raw = json!({
        "method": "agent.event",
        "params": {
            "event": {
                "type": "tool_result",
                "tool": "edit",
                "tool_call_id": "tool-1",
                "is_error": false,
                "result": "{}",
                "display": {
                    "kind": "diff",
                    "summary": "updated file",
                    "file_path": "demo.txt",
                    "diff": "--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-old line\n+new line"
                }
            }
        }
    })
    .to_string();
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) =
        parse_runtime_output(&raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(update.tool_call_id, "tool-1");
    assert_eq!(update.tool, "edit");
    let fingerprint = update.edit_diff_fingerprint.expect("edit diff fingerprint");
    assert!(fingerprint.contains("--- a/demo.txt"));
    assert!(fingerprint.contains("+new line"));
    assert!(lines
        .iter()
        .any(|line| line.plain_text().contains("+ new line")));
}

#[test]
fn parse_runtime_output_apply_patch_tool_result_tracks_diff_metadata_by_tool_call() {
    let raw = json!({
        "method": "agent.event",
        "params": {
            "event": {
                "type": "tool_result",
                "tool": "apply_patch",
                "tool_call_id": "tool-2",
                "is_error": false,
                "result": "{}",
                "display": {
                    "kind": "diff",
                    "summary": "Applied patch to 1 file(s)",
                    "file_path": "demo.txt",
                    "diff": "--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-old line\n+new line"
                }
            }
        }
    })
    .to_string();
    let RuntimeMsg::Agent(AgentMsg::ToolCallResult { update, lines, .. }) =
        parse_runtime_output(&raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(update.tool_call_id, "tool-2");
    assert_eq!(update.tool, "apply_patch");
    let fingerprint = update
        .edit_diff_fingerprint
        .expect("apply_patch diff fingerprint");
    assert!(fingerprint.contains("--- a/demo.txt"));
    assert!(fingerprint.contains("+new line"));
    assert!(lines
        .iter()
        .any(|line| line.plain_text().contains("+ new line")));
}

#[test]
fn parse_runtime_output_formats_structured_permission_preview_with_diff() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"edit","diff":"--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-old line\n+new line","truncated":true}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines[0].kind(), LogKind::Space);
    assert_eq!(lines[1].kind(), LogKind::Status);
    assert!(lines[1]
        .plain_text()
        .contains("Proposed edit changes (preview)"));
    assert_eq!(lines[2].kind(), LogKind::DiffRemoved);
    assert_eq!(lines[3].kind(), LogKind::DiffAdded);
    assert_eq!(
        lines.last().map(LogLine::plain_text),
        Some("  ...".to_string())
    );
}

#[test]
fn parse_runtime_output_formats_structured_permission_preview_with_summary() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"write","summary":"Preview unavailable: dry-run failed"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines[0].kind(), LogKind::Space);
    assert_eq!(lines[1].kind(), LogKind::Status);
    assert!(lines[1]
        .plain_text()
        .contains("Proposed write changes (preview)"));
    assert_eq!(lines[2].kind(), LogKind::DiffMeta);
    assert_eq!(
        lines[2].plain_text(),
        "  Preview unavailable: dry-run failed"
    );
}

#[test]
fn parse_runtime_output_formats_structured_permission_ready_as_status_summary() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.ready","tool":"edit","tool_call_id":"tool-1"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionReady { update, lines }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(lines[0].kind(), LogKind::Space);
    assert_eq!(lines[1].kind(), LogKind::Status);
    assert_eq!(
        lines[1].plain_text(),
        "Review edit changes, then choose Allow or Deny"
    );
    assert_eq!(
        update.as_ref().map(|update| update.tool_call_id.as_str()),
        Some("tool-1")
    );
}

#[test]
fn parse_runtime_output_hides_legacy_permission_raw_args_text_event() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"text","content":"Permission request raw args (shell):\n{\"task_id\":\"t1\"}"}}}"#;
    let parsed = parse_runtime_output(raw);
    assert!(matches!(parsed, RuntimeMsg::Ignored));
}

#[test]
fn parse_runtime_output_preserves_code_block_syntax_spans_after_prefix() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"text","content":"```rust\nfn main() {}\n```"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::Text { lines, .. }) = parse_runtime_output(raw) else {
        panic!("unexpected runtime message");
    };

    assert_eq!(lines.len(), 2);
    let code = &lines[1];
    assert_eq!(code.kind(), LogKind::AssistantCode);
    assert_eq!(code.spans()[0].text, "  ");
    assert!(code.spans().iter().skip(1).any(|span| span.fg.is_some()));
}

#[test]
fn parse_runtime_output_preserves_typescript_fence_language_hint() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"text","content":"```typescript\nconst value: number = 1;\n```"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::Text { lines, .. }) = parse_runtime_output(raw) else {
        panic!("unexpected runtime message");
    };

    assert_eq!(lines.len(), 2);
    let code = &lines[1];
    assert_eq!(code.kind(), LogKind::AssistantCode);
    assert_eq!(code.spans()[0].text, "  ");
    assert!(code.spans().iter().skip(1).any(|span| span.fg.is_some()));
}

#[test]
fn permission_preview_diff_fenced_code_uses_code_block_background_with_diff_overlay() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"write","diff":"--- a/demo.md\n+++ b/demo.md\n@@ -1,4 +1,4 @@\n ```ts\n-const value = 1;\n+const value = 2;\n ```"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };

    let added_line = lines
        .iter()
        .find(|line| line.plain_text().contains("+ const value = 2;"))
        .expect("added diff line");
    assert_eq!(added_line.kind(), LogKind::DiffAdded);
    assert!(added_line
        .spans()
        .iter()
        .any(|span| span.kind == LogKind::DiffAdded));
}

#[test]
fn permission_preview_diff_uses_file_extension_for_non_fenced_syntax_highlight() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"edit","diff":"--- a/demo-write-edit.ts\n+++ b/demo-write-edit.ts\n@@ -1,2 +1,2 @@\n-const retries = 1;\n+const retries = 3;"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };

    let added_line = lines
        .iter()
        .find(|line| line.plain_text().contains("+ const retries = 3;"))
        .expect("added ts line");
    assert_eq!(added_line.kind(), LogKind::DiffAdded);
    assert!(added_line.spans().iter().any(|span| span.fg.is_some()));
}

#[test]
fn permission_preview_diff_uses_file_path_hint_when_headers_are_missing() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"write","file_path":"demo-write-edit.ts","diff":"@@ -1 +1 @@\n-const retries = 1;\n+const retries = 3;"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };

    let added_line = lines
        .iter()
        .find(|line| line.plain_text().contains("+ const retries = 3;"))
        .expect("added ts line");
    assert_eq!(added_line.kind(), LogKind::DiffAdded);
    assert!(added_line.spans().iter().any(|span| span.fg.is_some()));
}

#[test]
fn permission_preview_diff_ts_write_case_emits_colored_spans() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"write","file_path":"demo-write-edit-4.ts","diff":"--- demo-write-edit-4.ts\n+++ demo-write-edit-4.ts\n@@ -0,0 +1,3 @@\n+export type Item = {\n+  id: string;\n+  score: number;"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };

    let added_line = lines
        .iter()
        .find(|line| line.plain_text().contains("+ export type Item"))
        .expect("added write line");
    assert_eq!(added_line.kind(), LogKind::DiffAdded);
    assert!(added_line.spans().iter().any(|span| span.fg.is_some()));
}

#[test]
fn permission_preview_diff_uses_explicit_language_hint() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"edit","file_path":"notes.unknown","language":"rust","diff":"@@ -1 +1 @@\n-fn old() {}\n+fn new() {}"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };

    let added_line = lines
        .iter()
        .find(|line| line.plain_text().contains("+ fn new() {}"))
        .expect("added rust line");
    assert_eq!(added_line.kind(), LogKind::DiffAdded);
    assert!(added_line.spans().iter().any(|span| span.fg.is_some()));
}

#[test]
fn permission_preview_diff_styles_line_numbers_and_markers() {
    let raw = r#"{"method":"agent.event","params":{"event":{"type":"permission.preview","tool":"edit","diff":"--- a/demo.txt\n+++ b/demo.txt\n@@ -1 +1 @@\n-old line\n+new line"}}}"#;
    let RuntimeMsg::Agent(AgentMsg::PermissionPreview {
        update: None,
        lines,
    }) = parse_runtime_output(raw)
    else {
        panic!("unexpected runtime message");
    };

    let removed_line = lines
        .iter()
        .find(|line| line.plain_text().contains("- old line"))
        .expect("removed line");
    let added_line = lines
        .iter()
        .find(|line| line.plain_text().contains("+ new line"))
        .expect("added line");

    assert_eq!(removed_line.spans()[1].fg, Some(DIFF_NUMBER_FG));
    assert_eq!(added_line.spans()[1].fg, Some(DIFF_NUMBER_FG));
    assert_eq!(removed_line.spans()[2].fg, Some(DIFF_REMOVED_MARKER_FG));
    assert_eq!(added_line.spans()[2].fg, Some(DIFF_ADDED_MARKER_FG));
}

#[test]
fn limited_edit_diff_lines_truncates_output() {
    let diff = "--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-old\n+new";
    let (lines, truncated) = limited_edit_diff_lines_with_hint(diff, 1, None);
    assert!(truncated);
    assert_eq!(lines.len(), 1);
}

#[test]
fn parse_runtime_output_parses_live_and_replayed_steer_applied() {
    let RuntimeMsg::Agent(AgentMsg::SteerApplied {
        steer_id, lines, ..
    }) = parse_runtime_output(
        r#"{"method":"agent.event","params":{"run_id":"run-1","event":{"type":"steer_applied","steer_id":"s1","content":[{"type":"text","text":"focus here"},{"type":"image_url","image_url":{"url":"data:image/png;base64,AA"}}]}}}"#,
    )
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(steer_id, "s1");
    assert!(lines.iter().any(|line| line.plain_text() == "> focus here"));
    assert!(lines.iter().any(|line| line.plain_text() == "  [image]"));

    let RuntimeMsg::LogLines(lines) = parse_runtime_output(
        r#"{"method":"agent.event","params":{"run_id":"run-1","meta":{"replayed":true},"event":{"type":"steer_applied","steer_id":"s1","content":"old steer"}}}"#,
    ) else {
        panic!("unexpected runtime message");
    };
    assert!(lines.iter().any(|line| line.plain_text() == "> old steer"));
}

#[test]
fn parse_runtime_output_parses_unconsumed_steer_ids_on_terminal_run_status() {
    let RuntimeMsg::RunControl(RunControlMsg::Status {
        status,
        unconsumed_steer_ids,
        ..
    }) = parse_runtime_output(
        r#"{"method":"run.status","params":{"run_id":"run-1","status":"completed","unconsumed_steer_ids":["s2","s3"]}}"#,
    )
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(status, "completed");
    assert_eq!(
        unconsumed_steer_ids,
        vec!["s2".to_string(), "s3".to_string()]
    );

    let RuntimeMsg::RunControl(RunControlMsg::Status {
        status,
        unconsumed_steer_ids,
        ..
    }) = parse_runtime_output(
        r#"{"method":"run.status","params":{"run_id":"run-1","status":"error","message":"boom","unconsumed_steer_ids":["s4"],"error":{"name":"Error","message":"boom"}}}"#,
    )
    else {
        panic!("unexpected runtime message");
    };
    assert_eq!(status, "error");
    assert_eq!(unconsumed_steer_ids, vec!["s4".to_string()]);
}
