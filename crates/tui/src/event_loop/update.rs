use super::{input, runtime};
use crate::app::effect::Effect;
use crate::app::runtime::{RuntimeMsg, RuntimeTx};
use crate::app::self_update::{self, UpdateControlCompletion};
use crate::app::state::LogKind;
use crate::app::util::{attachments::ImportedBatch, PerfMemorySample};
use crate::app::AppState;
use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};
use std::time::{Duration, Instant};

const CTRL_C_FORCE_QUIT_WINDOW: Duration = Duration::from_secs(2);

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ExitAction {
    #[default]
    None,
    DrawThenExit,
    ExitNow,
}

#[derive(Default)]
pub(crate) struct UpdateResult {
    pub(crate) effects: Vec<Effect>,
    pub(crate) needs_redraw: bool,
    pub(crate) exit: ExitAction,
    pub(crate) skip_post_input_tick: bool,
}

pub(crate) enum Msg<'a> {
    Runtime(RuntimeMsg),
    Local(LocalMsg),
    PreDrawTick {
        startup_pending: bool,
        pending_initial_message: &'a mut Option<String>,
    },
    Terminal(TerminalInput),
    PostInputTick {
        now: Instant,
        startup_pending: bool,
    },
}

pub(crate) enum LocalMsg {
    PollImagePreview,
    UpdateControl(UpdateControlCompletion),
    PollStartupConfirmations,
    ClipboardImportStarted(Result<String, String>),
    ClipboardImported {
        marker: String,
        result: Result<ImportedBatch, String>,
    },
    ClipboardWritten {
        result: Result<usize, String>,
        now: Instant,
    },
    RuntimeExited(String),
    MemorySample(PerfMemorySample),
}

pub(crate) struct TerminalInput {
    pub(crate) event: Event,
    pub(crate) now: Instant,
    pub(crate) startup_pending: bool,
    pub(crate) owned_selection_enabled: bool,
    pub(crate) frame_dirty: bool,
    pub(crate) update_choice_size_matches: bool,
}

pub(crate) fn update(app: &mut AppState, msg: Msg<'_>, tx: &mut dyn RuntimeTx) -> UpdateResult {
    let mut result = UpdateResult::default();
    result.needs_redraw = match msg {
        Msg::Runtime(msg) => runtime::apply_runtime_msg(app, msg, tx),
        Msg::Local(msg) => apply_local(app, msg, &mut result),
        Msg::PreDrawTick {
            startup_pending,
            pending_initial_message,
        } => {
            if app.worktree_open.input_locked() || !app.runtime_ready() {
                return result;
            }
            if app.needs_session_choice() {
                // A launch prompt targeted the failed resume. Choosing a different
                // conversation later must not silently submit that prompt there.
                if let Some(message) = pending_initial_message.take() {
                    app.recovered_drafts.push_front(message);
                    app.push_line(
                        LogKind::Status,
                        "Initial prompt held for review. Use /queue edit or /queue discard.",
                    );
                    result.needs_redraw = true;
                    return result;
                }
            }
            input::maybe_request_skills_catalog(app, tx);
            if startup_pending {
                return result;
            }

            let mut started = false;
            if runtime::can_auto_start_initial_message(app) {
                if let Some(message) = pending_initial_message.take() {
                    if crate::app::handlers::command::start_prompt_run(app, tx, &message)
                        && app.remote.is_none()
                    {
                        app.clear_composer();
                    }
                    started = true;
                }
            }
            let dispatched = crate::app::handlers::command::try_dispatch_queued_prompt(app, tx);
            started || dispatched
        }
        Msg::Terminal(input) => apply_terminal(app, input, tx, &mut result),
        Msg::PostInputTick {
            now,
            startup_pending,
        } => {
            let mut redraw = app.runtime_ready()
                && !startup_pending
                && !app.worktree_open.input_locked()
                && crate::app::goal::tick(app, tx, now);
            redraw |= app.update_spinner(now);
            redraw |= app.expire_selection_notice(now);
            redraw
        }
    };
    result
}

fn apply_local(app: &mut AppState, msg: LocalMsg, result: &mut UpdateResult) -> bool {
    match msg {
        LocalMsg::PollImagePreview => {
            // A completed worker cannot reopen a preempted preview.
            let preempted = app.image_preview.is_open() && app.has_interaction_panel();
            if preempted {
                app.image_preview.close();
            }
            let changed = app.image_preview.poll();
            preempted || changed
        }
        LocalMsg::UpdateControl(completion) => {
            self_update::apply_completion(app, completion);
            true
        }
        LocalMsg::PollStartupConfirmations => crate::app::startup_confirmations::poll(app),
        LocalMsg::ClipboardImportStarted(result) => {
            app.apply_clipboard_import_start(result);
            true
        }
        LocalMsg::ClipboardImported { marker, result } => {
            app.complete_clipboard_import(&marker, result);
            true
        }
        LocalMsg::ClipboardWritten { result, now } => {
            let notice = match result {
                Ok(chars) => format!("Copied {chars} chars"),
                Err(error) => format!("Copy failed: {error}"),
            };
            app.set_selection_notice(notice, now);
            true
        }
        LocalMsg::RuntimeExited(status) => {
            app.push_line(LogKind::Runtime, format!("runtime exited: {status}"));
            result.exit = ExitAction::DrawThenExit;
            true
        }
        LocalMsg::MemorySample(sample) => app.record_memory_sample(sample),
    }
}

fn apply_terminal(
    app: &mut AppState,
    input: TerminalInput,
    tx: &mut dyn RuntimeTx,
    result: &mut UpdateResult,
) -> bool {
    if app.remote.is_some()
        && matches!(&input.event, Event::Key(key)
            if key.code == KeyCode::F(5)
                && key.modifiers.is_empty()
                && key.kind == KeyEventKind::Press)
    {
        app.request_reconnect();
        result.skip_post_input_tick = true;
        return true;
    }
    if app.worktree_open.input_locked() && !matches!(input.event, Event::Resize(_, _)) {
        result.skip_post_input_tick = true;
        if let Event::Key(key) = input.event {
            let ctrl_c =
                key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL);
            if key.kind == KeyEventKind::Press && (key.code == KeyCode::Esc || ctrl_c) {
                app.worktree_open = Default::default();
                app.last_ctrl_c_at = ctrl_c.then_some(input.now);
                app.push_line(LogKind::Status, "Opening checkout cancelled.");
                return true;
            }
        }
        return false;
    }
    match input.event {
        Event::Key(key) => {
            if key.kind != KeyEventKind::Press {
                result.skip_post_input_tick = true;
                return false;
            }
            if app.image_preview.handle_key(key.code, key.modifiers) {
                app.last_ctrl_c_at = None;
                result.skip_post_input_tick = true;
                return true;
            }
            if key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
                result.skip_post_input_tick = true;
                if app.last_ctrl_c_at.is_some_and(|previous| {
                    input.now.duration_since(previous) <= CTRL_C_FORCE_QUIT_WINDOW
                }) {
                    app.push_line(LogKind::Status, "Force quitting...");
                } else if input::handle_ctrl_c(app, tx) {
                    app.last_ctrl_c_at = Some(input.now);
                    return true;
                }
                result.exit = ExitAction::ExitNow;
                return false;
            }
            app.last_ctrl_c_at = None;
            if key.code == KeyCode::Enter {
                if !input.update_choice_size_matches {
                    app.render_state.drawn_update_choice = None;
                }
                if matches!(
                    app.overlays.runtime_dialogs.visible_top(),
                    Some(crate::app::VisibleRuntimeDialogRef::Pick(
                        crate::app::RuntimePickDialog::List(pick),
                    )) if matches!(pick.kind, crate::app::RuntimePickListKind::Approval { .. })
                        && app.render_state.drawn_approval_pick.as_ref()
                            != Some(&(pick.id.clone(), pick.selected))
                ) {
                    // Require the approval pick to be rendered at the current selection
                    // before Enter can confirm it (e.g. if it arrived during resize debounce).
                    return true;
                }
            }
            if let Some(redraw) =
                input::handle_non_main_key(app, key.code, key.modifiers, tx, &mut result.effects)
            {
                redraw
            } else if !input.startup_pending
                && input::handle_main_key(
                    app,
                    key.code,
                    key.modifiers,
                    tx,
                    &mut result.effects,
                    input.now,
                )
            {
                app.prune_unreferenced_attachments();
                true
            } else {
                false
            }
        }
        Event::Paste(text) => {
            let redraw = input::handle_paste(app, &text, input.startup_pending);
            if redraw {
                app.prune_unreferenced_attachments();
            }
            redraw
        }
        Event::Mouse(mouse) => input::handle_mouse_event(
            app,
            mouse,
            input.owned_selection_enabled,
            input.frame_dirty,
            &mut result.effects,
            input.now,
        ),
        Event::Resize(_, _) => {
            app.render_state.drawn_update_choice = None;
            app.render_state.drawn_approval_pick = None;
            app.clear_text_selection();
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::runtime::{parse_runtime_output, MockRuntimeTx};
    use crate::app::state::worktree::WorktreeOpenState;

    fn send_event(app: &mut AppState, tx: &mut MockRuntimeTx, event: Event) -> UpdateResult {
        update(
            app,
            Msg::Terminal(TerminalInput {
                event,
                now: Instant::now(),
                startup_pending: false,
                owned_selection_enabled: false,
                frame_dirty: false,
                update_choice_size_matches: true,
            }),
            tx,
        )
    }

    #[test]
    fn missing_resume_never_auto_sends_initial_text_to_a_later_selection() {
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.runtime_info.session_id = Some("gone".into());
        app.forget_missing_session();
        let mut initial = Some("initial".to_owned());
        for session in [None, Some("different")] {
            if let Some(id) = session {
                app.bind_remote_session(Some(id.into()));
            }
            update(
                &mut app,
                Msg::PreDrawTick {
                    startup_pending: false,
                    pending_initial_message: &mut initial,
                },
                &mut tx,
            );
            assert!(initial.is_none());
            assert_eq!(app.recovered_drafts.len(), 1);
            assert_eq!(app.recovered_drafts.front().unwrap(), "initial");
            assert!(tx.sent.iter().all(|r| r["method"] != "run.start"));
        }
    }

    #[test]
    fn opening_locks_submit_paste_approval_and_automatic_start() {
        use crossterm::event::KeyEvent;
        let mut app = AppState::default();
        let mut tx = MockRuntimeTx::default();
        app.input.insert_str("draft");
        app.worktree_open = WorktreeOpenState::Opening;
        let enter = Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE));
        assert!(send_event(&mut app, &mut tx, enter.clone()).skip_post_input_tick);
        send_event(&mut app, &mut tx, Event::Paste("text".into()));
        assert_eq!(app.input.current(), "draft");

        let prompt = parse_runtime_output(
            r#"{"jsonrpc":"2.0","id":"prompt","method":"ui.prompt.request","params":{"title":"Input","message":"Answer"}}"#,
        );
        update(&mut app, Msg::Runtime(prompt), &mut tx);
        assert!(app.overlays.runtime_dialogs.prompt.is_some());
        send_event(&mut app, &mut tx, enter);
        assert!(app.overlays.runtime_dialogs.prompt.is_some());

        let mut initial = Some("initial".into());
        update(
            &mut app,
            Msg::PreDrawTick {
                startup_pending: false,
                pending_initial_message: &mut initial,
            },
            &mut tx,
        );
        update(
            &mut app,
            Msg::PostInputTick {
                now: Instant::now(),
                startup_pending: false,
            },
            &mut tx,
        );
        assert_eq!(initial.as_deref(), Some("initial"));
        assert!(tx.sent.is_empty());
        assert!(send_event(&mut app, &mut tx, Event::Resize(55, 15)).needs_redraw);
        assert!(tx.sent.is_empty());
    }
    #[test]
    fn esc_and_first_ctrl_c_cancel_requested_or_opening_checkout() {
        use crossterm::event::KeyEvent;
        let entry = || {
            serde_json::from_value(serde_json::json!({
                "path": "/fixture/feature", "branch": "feature", "head_sha": null,
                "detached": false, "is_main": false, "is_current": false, "managed": true,
                "active": false, "pid": null, "locked": false, "prunable": false,
                "dirty": false, "base_sha": null, "created_branch": null,
            }))
            .unwrap()
        };
        let escape = Event::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE));
        let ctrl_c = Event::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL));

        for key in [escape, ctrl_c.clone()] {
            for state in [
                WorktreeOpenState::Requested {
                    entry: entry(),
                    primary_root: Some("/fixture".into()),
                },
                WorktreeOpenState::Opening,
            ] {
                let mut app = AppState {
                    worktree_open: state,
                    ..AppState::default()
                };
                let mut tx = MockRuntimeTx::default();
                app.input.insert_str("draft");
                let result = send_event(&mut app, &mut tx, key.clone());
                assert_eq!(result.exit, ExitAction::None);
                assert!(result.needs_redraw && result.skip_post_input_tick);
                assert!(!app.worktree_open.input_locked());
                assert_eq!(app.input.current(), "draft");
                assert_eq!(
                    app.log.last().unwrap().plain_text(),
                    "Opening checkout cancelled."
                );
                assert!(tx.sent.is_empty());
                if key == ctrl_c {
                    let result = send_event(&mut app, &mut tx, ctrl_c.clone());
                    assert_eq!(result.exit, ExitAction::ExitNow);
                } else {
                    assert!(app.last_ctrl_c_at.is_none());
                }
            }
        }
    }
}
