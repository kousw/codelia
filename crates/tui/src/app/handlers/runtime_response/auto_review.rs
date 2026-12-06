use super::formatters::push_rpc_error;
use crate::app::runtime::RpcResponse;
use crate::app::state::LogKind;
use crate::app::AppState;
use crate::protocol::{decode_result, methods, AutoReviewStatus};

pub(super) fn handle(app: &mut AppState, response: RpcResponse) {
    if let Some(error) = response.error {
        push_rpc_error(app, "/auto-approve", &error);
        return;
    }
    let Some(result) = response.result else {
        app.push_line(
            LogKind::Error,
            "The runtime did not report an Auto approve status.",
        );
        return;
    };
    let result = match decode_result::<methods::AutoReviewConfigure>(result) {
        Ok(result) => result,
        Err(error) => {
            super::push_protocol_mismatch(app, &error);
            return;
        }
    };
    app.auto_review_confined_launch_inherited = result.confined_launch_inherited == Some(true)
        && result.confined_launch_enabled != Some(false);
    let (kind, message) = status(app, &result);
    let state = Some(result.state.as_str());
    let reviewer_mode = result.mode.as_ref().map(|mode| mode.as_str());
    let confined_source = result
        .confined_launch_source
        .as_ref()
        .map(|source| source.as_str());
    if push_confined_status(
        app,
        state,
        reviewer_mode,
        confined_source,
        result.confined_launch_enabled,
        result
            .confined_launch_issue
            .as_ref()
            .map(|issue| issue.as_str()),
        result.issue.as_ref().map(|issue| issue.as_str()),
    ) {
        push_full_access_note_if_needed(app);
        return;
    }
    let label = result.label.as_deref();
    if state == Some("active") {
        let mode = match result.mode.as_ref().map(|mode| mode.as_str()) {
            Some("follow") => Some("Follow chat provider"),
            Some("pin") => Some("Custom model"),
            _ => None,
        };
        let selection = mode
            .into_iter()
            .chain(label)
            .collect::<Vec<_>>()
            .join(" · ");
        if !selection.is_empty() {
            app.push_line(kind, format!("{message} {selection}"));
            push_full_access_note_if_needed(app);
            return;
        }
    }
    app.push_line(kind, message);
    push_full_access_note_if_needed(app);
}

pub(super) fn push_full_access_note_if_needed(app: &mut AppState) {
    if app.runtime_info.sandbox_mode.as_deref() == Some("full-access") {
        app.push_line(
            LogKind::Status,
            "Note: Sandbox mode is full-access, so operations run without confirmation (except explicit deny rules) and Auto approve settings have no effect until you switch to a confined sandbox.",
        );
    }
}

pub(super) fn push_confined_status(
    app: &mut AppState,
    reviewer_state: Option<&str>,
    reviewer_mode: Option<&str>,
    confined_source: Option<&str>,
    confined_enabled: Option<bool>,
    confined_issue: Option<&str>,
    reviewer_issue: Option<&str>,
) -> bool {
    match confined_enabled {
        Some(false) => {
            let off_message = match confined_source {
                Some("inherited") => "Auto approve is off (inherited).",
                Some("global_default") => "Auto approve is off (global default).",
                _ => "Auto approve is off for this workspace.",
            };
            app.push_line(LogKind::Status, off_message);
            if confined_issue.is_some() {
                app.push_line(
                    LogKind::Error,
                    "The workspace Auto approve setting could not be verified.",
                );
            } else if matches!(
                reviewer_issue,
                Some("review_reconfigure_required" | "review_config_unavailable")
            ) {
                app.push_line(LogKind::Status, unavailable_message(reviewer_issue));
            }
            true
        }
        _ if reviewer_state != Some("active")
            && (confined_enabled == Some(true) || app.auto_review_confined_launch_inherited) =>
        {
            let review_explicitly_off = reviewer_state == Some("off") && reviewer_mode.is_some();
            let text = if app.auto_review_confined_launch_inherited
                || confined_source == Some("inherited")
            {
                if review_explicitly_off {
                    "Auto approve is on (inherited) for confined parent shell launches (review model: off)."
                } else {
                    "Auto approve is on (inherited) for confined parent shell launches."
                }
            } else if confined_source == Some("global_default") {
                if review_explicitly_off {
                    "Auto approve is on (global default) for confined parent shell launches (review model: off)."
                } else {
                    "Auto approve is on (global default) for confined parent shell launches."
                }
            } else if review_explicitly_off {
                "Auto approve is on for confined parent shell launches (review model: off)."
            } else {
                "Auto approve is on for confined parent shell launches."
            };
            app.push_line(LogKind::Status, text);
            if reviewer_state == Some("unavailable") {
                app.push_line(
                    LogKind::Status,
                    unavailable_message(reviewer_issue.or(Some("review_config_unavailable"))),
                );
            }
            true
        }
        _ => false,
    }
}

pub(super) fn unavailable_message(issue: Option<&str>) -> &'static str {
    match issue {
        Some("review_chat_provider_unresolved") => {
            "The Auto approve review model is waiting for the chat provider to resolve."
        }
        Some("review_chat_provider_unsupported") => {
            "The Auto approve review model is unavailable for this chat provider."
        }
        Some("unregistered_review_model") => {
            "The Auto approve review model is unavailable. Choose a registered provider and model."
        }
        Some("review_reconfigure_required") => {
            "Run /auto-approve global to update your saved Auto approve review model settings."
        }
        Some("review_auth_unavailable") => {
            "The Auto approve review model needs authentication for the selected provider."
        }
        Some("review_auth_incompatible") => {
            "The Auto approve review model does not support the current authentication method."
        }
        Some("review_config_unavailable") => {
            "The Auto approve review model settings could not be verified."
        }
        _ => "Auto approve is unavailable. Check the user settings.",
    }
}

pub(super) fn active_message(app: &AppState) -> &'static str {
    active_message_for_source(app, None)
}

fn active_message_for_source(app: &AppState, confined_source: Option<&str>) -> &'static str {
    if app.auto_review_confined_launch_inherited || confined_source == Some("inherited") {
        "Auto approve is on (inherited)."
    } else if confined_source == Some("global_default") {
        "Auto approve is on (global default)."
    } else {
        "Auto approve is on."
    }
}

fn status(app: &AppState, result: &AutoReviewStatus) -> (LogKind, &'static str) {
    match Some(result.state.as_str()) {
        Some("off") => (LogKind::Status, "Auto approve is off."),
        Some("active") => (
            LogKind::Status,
            active_message_for_source(
                app,
                result
                    .confined_launch_source
                    .as_ref()
                    .map(|source| source.as_str()),
            ),
        ),
        Some("unavailable") => {
            let issue = result.issue.as_ref().map(|issue| issue.as_str());
            let kind = if issue == Some("review_chat_provider_unresolved") {
                LogKind::Status
            } else {
                LogKind::Error
            };
            (kind, unavailable_message(issue))
        }
        _ => (
            LogKind::Error,
            "The runtime did not report an Auto approve status.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configure_status_sets_and_clears_inherited_auto_approve() {
        let mut app = AppState::default();
        for (result, inherited, message) in [
            (
                serde_json::json!({"state": "active", "confined_launch_enabled": true, "confined_launch_inherited": true}),
                true,
                "Auto approve is on (inherited).",
            ),
            (
                serde_json::json!({"state": "off", "confined_launch_enabled": false}),
                false,
                "Auto approve is off for this workspace.",
            ),
            (
                serde_json::json!({"state": "off", "confined_launch_enabled": true, "confined_launch_inherited": true}),
                true,
                "Auto approve is on (inherited) for confined parent shell launches.",
            ),
            (
                serde_json::json!({"state": "active", "confined_launch_enabled": true}),
                false,
                "Auto approve is on.",
            ),
        ] {
            handle(
                &mut app,
                RpcResponse {
                    id: "configure".into(),
                    result: Some(result),
                    error: None,
                },
            );
            assert_eq!(app.auto_review_confined_launch_inherited, inherited);
            assert_eq!(app.log.last().unwrap().plain_text(), message);
        }
    }

    #[test]
    fn reviewer_authentication_error_keeps_enabled_workspace_visible() {
        let mut app = AppState::default();
        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(
                    serde_json::json!({"state": "unavailable", "confined_launch_enabled": true, "issue": "review_auth_unavailable"}),
                ),
                error: None,
            },
        );
        assert_eq!(app.log.len(), 2);
        assert!(app.log[0].plain_text().contains("Auto approve is on"));
        assert!(app.log[1].plain_text().contains("needs authentication"));
    }

    #[test]
    fn active_selection_is_reported_in_one_line() {
        let mut app = AppState::default();
        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "active",
                    "mode": "pin",
                    "label": "Google / gemini-4-hydrogen (Experimental / decision quality untested)",
                    "details": ["Destination https://generativelanguage.googleapis.com/v1beta/interactions",
                                "Billing uses the configured Google API account."]
                })),
                error: None,
            },
        );
        let rendered = app
            .log
            .iter()
            .map(|line| line.plain_text())
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(rendered.lines().count(), 1);
        assert!(rendered.starts_with("Auto approve is on."));
        assert!(rendered.contains("Custom model"));
        assert!(rendered.contains("Experimental / decision quality untested"));
    }

    #[test]
    fn status_identifies_authentication_problems() {
        for (issue, expected) in [
            (
                "review_auth_unavailable",
                "The Auto approve review model needs authentication for the selected provider.",
            ),
            (
                "review_auth_incompatible",
                "The Auto approve review model does not support the current authentication method.",
            ),
        ] {
            let mut app = AppState::default();
            handle(
                &mut app,
                RpcResponse {
                    id: "review".into(),
                    result: Some(serde_json::json!({"state": "unavailable", "issue": issue})),
                    error: None,
                },
            );
            assert_eq!(app.log.last().unwrap().plain_text(), expected);
        }
    }

    #[test]
    fn off_workspace_reports_unverifiable_reviewer_config_issue() {
        let mut app = AppState::default();
        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "unavailable",
                    "confined_launch_enabled": false,
                    "issue": "review_config_unavailable"
                })),
                error: None,
            },
        );
        assert_eq!(app.log.len(), 2);
        assert!(app.log[0].plain_text().contains("Auto approve is off"));
        assert!(app.log[1]
            .plain_text()
            .contains("review model settings could not be verified"));
    }

    #[test]
    fn auto_approve_status_adds_full_access_note_for_both_on_and_off_in_full_access() {
        let mut app = AppState::default();
        app.runtime_info.sandbox_mode = Some("full-access".into());
        handle(
            &mut app,
            RpcResponse {
                id: "review-on".into(),
                result: Some(serde_json::json!({
                    "state": "off",
                    "confined_launch_enabled": true
                })),
                error: None,
            },
        );
        assert_eq!(app.log.len(), 2);
        assert!(app.log[0].plain_text().contains("Auto approve is on"));
        assert!(app.log[1]
            .plain_text()
            .contains("Auto approve settings have no effect"));

        app.log.clear();
        handle(
            &mut app,
            RpcResponse {
                id: "review-off".into(),
                result: Some(serde_json::json!({
                    "state": "off",
                    "confined_launch_enabled": false
                })),
                error: None,
            },
        );
        assert_eq!(app.log.len(), 2);
        assert!(app.log[0].plain_text().contains("Auto approve is off"));
        assert!(app.log[1]
            .plain_text()
            .contains("Auto approve settings have no effect"));
    }

    #[test]
    fn global_default_source_is_indicated_in_status_output() {
        let mut app = AppState::default();
        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "off",
                    "confined_launch_enabled": true,
                    "confined_launch_source": "global_default",
                    "default_launch_mode": "auto"
                })),
                error: None,
            },
        );
        assert_eq!(
            app.log.last().unwrap().plain_text(),
            "Auto approve is on (global default) for confined parent shell launches."
        );

        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "active",
                    "mode": "follow",
                    "label": "OpenAI / gpt-6-luna",
                    "confined_launch_enabled": true,
                    "confined_launch_source": "global_default",
                    "default_launch_mode": "auto"
                })),
                error: None,
            },
        );
        assert_eq!(
            app.log.last().unwrap().plain_text(),
            "Auto approve is on (global default). Follow chat provider · OpenAI / gpt-6-luna"
        );

        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "off",
                    "mode": "follow",
                    "confined_launch_enabled": true,
                    "confined_launch_source": "workspace"
                })),
                error: None,
            },
        );
        assert_eq!(
            app.log.last().unwrap().plain_text(),
            "Auto approve is on for confined parent shell launches (review model: off)."
        );

        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "off",
                    "confined_launch_enabled": false,
                    "confined_launch_source": "inherited"
                })),
                error: None,
            },
        );
        assert_eq!(
            app.log.last().unwrap().plain_text(),
            "Auto approve is off (inherited)."
        );

        handle(
            &mut app,
            RpcResponse {
                id: "review".into(),
                result: Some(serde_json::json!({
                    "state": "off",
                    "confined_launch_enabled": false,
                    "confined_launch_source": "global_default"
                })),
                error: None,
            },
        );
        assert_eq!(
            app.log.last().unwrap().plain_text(),
            "Auto approve is off (global default)."
        );

        assert!(unavailable_message(Some("review_reconfigure_required"))
            .contains("/auto-approve global"));
    }
}
