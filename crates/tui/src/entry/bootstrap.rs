use crate::app::handlers::panels::{request_session_history, request_session_open};
use crate::app::runtime::{send_model_list, RuntimeTx};
use crate::app::state::{LogKind, LogLine, LogSpan, LogTone};
use crate::app::{AppState, ModelListMode, ModelSetScope, PendingRpc};
use crate::entry::cli::{resolve_version_label, ResumeMode};
use crate::protocol::SessionListScope;
use std::path::{Path, PathBuf};
use unicode_width::UnicodeWidthStr;

const MAX_UPDATE_NOTICE_BYTES: u64 = 8 * 1024;
const MAX_UPDATE_NOTICES: usize = 4;
const MAX_STARTUP_NOTICES: usize = 8;
const MAX_UPDATE_NOTICE_CHARS: usize = 300;

fn sanitize_notice_line(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated: String = trimmed.chars().take(MAX_UPDATE_NOTICE_CHARS).collect();
    Some(truncated)
}

pub(crate) fn sanitize_startup_notices(raw: &[String]) -> Vec<String> {
    raw.iter()
        .filter_map(|item| sanitize_notice_line(item))
        .take(MAX_STARTUP_NOTICES)
        .collect()
}

pub(crate) fn read_update_notices_from_path(path: &Path) -> Vec<String> {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return Vec::new();
    };
    if !meta.file_type().is_file() || meta.len() > MAX_UPDATE_NOTICE_BYTES {
        return Vec::new();
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    let Some(items) = parsed.get("notices").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| item.as_str().and_then(sanitize_notice_line))
        .take(MAX_UPDATE_NOTICES)
        .collect()
}

fn load_startup_update_notices() -> Vec<String> {
    let Some(file) = crate::entry::launch_context::launch_context()
        .update_notice_file
        .as_deref()
    else {
        return Vec::new();
    };
    if file.trim().is_empty() {
        return Vec::new();
    }
    read_update_notices_from_path(Path::new(file))
}

const WORDMARK: [&str; 2] = [" █▀▀ █▀█ █▀▄ █▀▀ █░░ █ ▄▀█", " █▄▄ █▄█ █▄▀ ██▄ █▄▄ █ █▀█"];

fn startup_header(version: &str, columns: usize) -> Vec<LogLine> {
    let hints = [
        "/ commands · Tab complete · Ctrl+J newline",
        "/ commands · Ctrl+J newline",
        "/ commands",
    ];
    let beside = columns.saturating_sub(WORDMARK[0].width() + 3);
    let hint_for = |width| hints.into_iter().find(|hint| hint.width() <= width);
    let mut lines = Vec::new();
    if let Some(hint) = hint_for(beside).filter(|_| version.width() <= beside) {
        for (logo, text) in WORDMARK.into_iter().zip([version, hint]) {
            lines.push(LogLine::new_with_spans(vec![
                LogSpan::new(LogKind::System, LogTone::Summary, logo),
                LogSpan::new(LogKind::System, LogTone::Detail, format!("   {text}")),
            ]));
        }
    } else {
        if columns >= WORDMARK[0].width() {
            lines.extend(WORDMARK.map(|logo| LogLine::new(LogKind::System, logo)));
        }
        // Keep dev build identifiers intact on narrow launch terminals.
        let mut part = String::new();
        for word in version.split(' ') {
            if !part.is_empty() && columns > 0 && part.width() + 1 + word.width() > columns {
                lines.push(LogLine::new(LogKind::System, std::mem::take(&mut part)));
            }
            if !part.is_empty() {
                part.push(' ');
            }
            part.push_str(word);
        }
        lines.push(LogLine::new(LogKind::System, part));
        if let Some(hint) = hint_for(columns) {
            lines.push(LogLine::new_with_tone(
                LogKind::System,
                LogTone::Detail,
                hint,
            ));
        }
    }
    lines
}

pub(crate) fn build_initial_app(
    debug_print: bool,
    debug_perf: bool,
    diagnostics: bool,
    pending_initial_message: Option<&str>,
) -> AppState {
    let mut app = AppState::default();
    let launch = crate::entry::launch_context::launch_context();
    app.update_control_launcher = launch.update_control.as_ref().and_then(|control| {
        crate::app::self_update::LauncherPaths::new(
            PathBuf::from(&control.node),
            control.entry.as_ref().map(PathBuf::from),
        )
        .map(|paths| paths.with_runtime_args(control.runtime_args.clone()))
    });
    if app.update_control_launcher.is_some() {
        app.startup_confirmations =
            crate::app::startup_confirmations::StartupConfirmations::from_list(
                &launch.startup_confirmations,
            );
    }
    app.enable_debug_print = debug_print;
    app.debug_perf_enabled = debug_perf;
    app.diagnostics_transcript_enabled = diagnostics;

    let columns = crossterm::terminal::size().map_or(0, |(width, _)| usize::from(width));
    app.extend_lines(startup_header(&resolve_version_label(), columns));
    app.push_line(LogKind::Space, "");

    let update_notices = load_startup_update_notices();
    if !update_notices.is_empty() {
        for notice in update_notices {
            app.push_line(LogKind::Status, notice);
        }
        app.push_line(LogKind::Space, "");
    }

    let startup_notices = sanitize_startup_notices(&launch.startup_notices);
    if !startup_notices.is_empty() {
        for notice in startup_notices {
            app.push_line(LogKind::Status, notice);
        }
        app.push_line(LogKind::Space, "");
    }

    if pending_initial_message.is_some() {
        app.push_line(
            LogKind::Status,
            "Queued initial prompt (`--initial-message`).",
        );
        app.push_line(LogKind::Space, "");
    }
    if app.enable_debug_print {
        app.push_line(
            LogKind::Status,
            "Debug logs enabled (`--debug` or CODELIA_DEBUG=1)",
        );
        app.push_line(LogKind::Space, "");
    }
    if app.debug_perf_enabled {
        app.push_line(
            LogKind::Status,
            "Debug perf panel enabled (`--debug-perf` or CODELIA_DEBUG=perf)",
        );
        app.push_line(LogKind::Space, "");
    }
    if diagnostics {
        app.push_line(
            LogKind::Status,
            "Run diagnostics enabled (`--diagnostics` or CODELIA_DEBUG=diagnostics)",
        );
        app.push_line(LogKind::Space, "");
    }

    app
}

pub(crate) fn request_initial_model_list(app: &mut AppState, tx: &mut dyn RuntimeTx) {
    if let Err(error) = crate::app::handlers::send_tracked_rpc(
        &mut app.rpc_pending,
        tx,
        PendingRpc::ModelList {
            mode: ModelListMode::Silent,
            scope: ModelSetScope::Config,
        },
        |tx, id| send_model_list(tx, id, None, false),
    ) {
        app.push_error_report("send error", error.to_string());
    }
}

pub(crate) fn apply_resume_startup(
    app: &mut AppState,
    tx: &mut dyn RuntimeTx,
    resume_mode: ResumeMode,
    initialize_id: String,
) {
    let resume_scope = match resume_mode {
        ResumeMode::Id(session_id) => {
            let short_id: String = session_id.chars().take(8).collect();
            app.runtime_info.session_id = Some(session_id);
            app.push_line(LogKind::Status, format!("Resume session {short_id}"));
            app.push_line(LogKind::Space, "");
            if let Some(session_id) = app.runtime_info.session_id.clone() {
                request_session_open(app, tx, &session_id);
                request_session_history(app, tx, &session_id);
            }
            None
        }
        ResumeMode::Picker(scope) => {
            let label = if scope == SessionListScope::Repository {
                "repository"
            } else {
                "current worktree"
            };
            app.push_line(
                LogKind::Status,
                format!("Resume picker: {label}. Press A to switch scope."),
            );
            app.push_line(LogKind::Space, "");
            Some(scope)
        }
        ResumeMode::None => None,
    };
    app.rpc_pending
        .insert(initialize_id, PendingRpc::Initialize { resume_scope });
}

#[cfg(test)]
mod tests {
    use super::{read_update_notices_from_path, sanitize_startup_notices};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn header_keeps_the_wordmark_and_build_identity_together_when_they_fit() {
        use unicode_width::UnicodeWidthStr;
        let version = "codelia 0.1.104 (dev cli:01234567 tui:89abcdef)";
        for columns in 12..=120 {
            let lines = super::startup_header(version, columns);
            let text: Vec<_> = lines.iter().map(|l| l.plain_text()).collect();
            assert!(text.join(" ").contains(version));
            assert_eq!(
                text[0].starts_with(super::WORDMARK[0]),
                columns >= super::WORDMARK[0].width()
            );
            assert!(text.iter().all(|line| line.width() <= columns
                || version.split_whitespace().any(|word| word == line)));
            if columns >= 80 {
                assert_eq!(text.len(), 2);
                assert!(text[1].contains("/ commands · Tab complete · Ctrl+J newline"));
            }
        }
    }

    #[test]
    fn sanitizes_and_caps_startup_notices() {
        let raw = vec![
            "Skipped worktree include a\n\u{1b}[31m".to_string(),
            "   ".to_string(),
            "n2".to_string(),
            "n3".to_string(),
            "n4".to_string(),
            "n5".to_string(),
            "n6".to_string(),
            "n7".to_string(),
            "n8".to_string(),
            "n9".to_string(),
        ];
        assert_eq!(
            sanitize_startup_notices(&raw),
            vec![
                "Skipped worktree include a  [31m",
                "n2",
                "n3",
                "n4",
                "n5",
                "n6",
                "n7",
                "n8",
            ]
        );
    }

    fn temp_path(name: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!("codelia-tui-notice-{name}-{nanos}.json"))
    }

    #[test]
    fn reads_sanitized_update_notices_and_caps_count() {
        let path = temp_path("valid");
        fs::write(
            &path,
            r#"{"notices":["Updated 0.1.0 -> 0.1.1\n\u001b[31m","   ","line 2","line 3","line 4","line 5"]}"#,
        )
        .expect("write notice fixture");
        let notices = read_update_notices_from_path(&path);
        let _ = fs::remove_file(&path);
        assert_eq!(
            notices,
            vec!["Updated 0.1.0 -> 0.1.1  [31m", "line 2", "line 3", "line 4",]
        );
    }

    #[test]
    fn ignores_missing_malformed_or_oversized_notice_files() {
        let missing = temp_path("missing");
        assert!(read_update_notices_from_path(&missing).is_empty());

        let malformed = temp_path("malformed");
        fs::write(&malformed, "{not json").expect("write malformed fixture");
        assert!(read_update_notices_from_path(&malformed).is_empty());
        let _ = fs::remove_file(&malformed);

        let huge = temp_path("huge");
        fs::write(&huge, format!(r#"{{"notices":["{}"]}}"#, "a".repeat(9000)))
            .expect("write huge fixture");
        assert!(read_update_notices_from_path(&huge).is_empty());
        let _ = fs::remove_file(&huge);
    }
}
