// Only retain the visible text. Old upload handles, shell output and serialized
// requests must never become inputs to the next session automatically.
use crate::app::state::LogKind;
use crate::app::AppState;

pub(crate) fn session_open_missing(app: &mut AppState) {
    // No prompt was rejected. Keep the draft and never send queued work
    // to a different session just because the selected one disappeared.
    app.forget_missing_session();
    let had_context = recover_queue(app, None);
    app.push_line(LogKind::Error, "Selected session no longer exists.");
    show_recovery_options(app, had_context);
}

fn recover_queue(app: &mut AppState, rejected: Option<crate::app::PendingPromptRun>) -> bool {
    let mut had_context = false;
    for item in rejected
        .into_iter()
        .chain(app.pending_prompt_queue.drain(..))
    {
        had_context |= item.attachment_count != 0 || item.shell_result_count != 0;
        app.recovered_drafts.push_back(item.display_text);
    }
    app.next_queue_dispatch_retry_at = None;
    app.overlays.queue_focus = None;
    had_context
}

pub(crate) fn session_missing(app: &mut AppState) {
    let rejected = app.dispatching_prompt.take();
    let mut had_context = recover_queue(app, rejected);
    app.forget_missing_session();
    app.runtime_info.attachment_session_epoch += 1;
    had_context |= app.referenced_attachment_count() != 0 || !app.pending_shell_results.is_empty();
    app.discard_composer_attachments();
    app.pending_shell_results.clear();
    app.image_preview.forget();
    app.push_line(
        LogKind::Error,
        "Session unavailable. It may have been deleted. Nothing was retried.",
    );
    show_recovery_options(app, had_context);
}

fn show_recovery_options(app: &mut AppState, had_context: bool) {
    if app.needs_session_choice() {
        app.push_line(
            LogKind::Status,
            "Choose a session with /session or restart before sending.",
        );
    } else {
        app.push_line(LogKind::Status, "The next message starts a new session.");
    }
    if !app.recovered_drafts.is_empty() {
        app.push_line(
            LogKind::Status,
            "Use /queue edit to review saved text or /queue discard to drop it.",
        );
    }
    if had_context {
        app.push_line(
            LogKind::Status,
            "Only text was kept. Reattach files or rerun shell commands if needed.",
        );
    }
}

// None means a normal queue command. Some(false) preserves the restored input.
pub(super) fn handle(app: &mut AppState, args: &str) -> Option<bool> {
    let mut parts = args.split_whitespace();
    let action = parts.next()?;
    if !matches!(action, "edit" | "discard") {
        return None;
    }
    if parts.next().is_some() {
        app.push_line(LogKind::Error, "usage: /queue edit | /queue discard");
        return Some(false);
    }
    let Some(text) = app.recovered_drafts.pop_front() else {
        app.push_line(LogKind::Status, "No recovered drafts.");
        return Some(true);
    };
    if action == "discard" {
        app.push_line(LogKind::Status, "Discarded one recovered draft.");
        return Some(true);
    }
    app.clear_composer();
    app.input.set_from(&text);
    app.push_line(
        LogKind::Status,
        "Recovered text only. Review before sending.",
    );
    Some(false)
}
