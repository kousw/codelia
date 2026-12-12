use crate::app::state::{LogKind, LogLine, LogSpan, LogTone};
use crate::app::AppState;

// All fields come from fixed ASCII labels and known sandbox/approval values.
pub(super) fn push_setting(app: &mut AppState, label: &str, value: &str, note: Option<&str>) {
    let width = app.last_wrap_width;
    let label = if width >= 40 {
        format!(" {label:<14}")
    } else {
        format!("{label} ")
    };
    let mut rows = Vec::new();
    let mut spans = Vec::new();
    let mut used = value.len();
    if width > 0 && label.len() + used > width {
        rows.push(LogLine::new_with_tone(
            LogKind::System,
            LogTone::Detail,
            label.trim_end(),
        ));
    } else {
        used += label.len();
        spans.push(LogSpan::new(LogKind::System, LogTone::Detail, label));
    }
    spans.push(LogSpan::new(LogKind::Status, LogTone::Summary, value));
    if let Some(note) = note {
        let note = format!(" ({note})");
        if used + note.len() > width && width > 0 {
            rows.push(LogLine::new_with_spans(std::mem::take(&mut spans)));
        }
        spans.push(LogSpan::new(LogKind::System, LogTone::Detail, note));
    }
    rows.push(LogLine::new_with_spans(spans));
    app.extend_lines(rows);
}

#[cfg(test)]
mod tests {
    use super::super::{apply_initialize_result, initialize_result};
    use super::*;

    #[test]
    fn startup_settings_preserve_legacy_and_inherited_sources() {
        let mut app = AppState {
            last_wrap_width: 80,
            ..AppState::default()
        };
        apply_initialize_result(
            &mut app,
            &initialize_result(serde_json::json!({
                "sandbox_mode": {"value": "workspace-write", "source": "project", "legacy": "trusted"},
                "local_host": {"auto_review": "active", "auto_review_confined_launch_inherited": true}
            })),
        );
        assert_eq!(
            app.log[0].plain_text(),
            " Sandbox       workspace-write (legacy trusted)"
        );
        assert_eq!(app.log[1].plain_text(), " Auto approve  on (inherited)");
        assert_eq!(
            app.runtime_info.sandbox_mode.as_deref(),
            Some("workspace-write")
        );
    }

    #[test]
    fn startup_keeps_full_access_and_migration_warnings_visible() {
        for (mode, warning) in [
            ("full-access", "Auto approve settings have no effect"),
            ("readonly", "To disable OS isolation"),
        ] {
            let mut app = AppState::default();
            apply_initialize_result(
                &mut app,
                &initialize_result(serde_json::json!({
                    "sandbox_mode": {"value": mode, "source": "project", "legacy": "full-access"},
                    "local_host": {"auto_review": "active"}
                })),
            );
            assert!(app
                .log
                .iter()
                .any(|line| line.plain_text().contains(warning)));
        }
    }

    #[test]
    fn workspace_off_takes_priority_and_narrow_notes_stay_whole() {
        let mut app = AppState {
            last_wrap_width: 38,
            ..AppState::default()
        };
        apply_initialize_result(
            &mut app,
            &initialize_result(serde_json::json!({
                "sandbox_mode": {"value": "workspace-write", "source": "project", "legacy": "trusted"},
                "local_host": {"auto_review": "active", "auto_review_confined_launch_enabled": false}
            })),
        );
        assert_eq!(app.log[0].plain_text(), "Sandbox workspace-write");
        assert_eq!(app.log[1].plain_text().trim(), "(legacy trusted)");
        assert_eq!(app.log[2].plain_text(), "Auto approve off (this workspace)");
    }
}
