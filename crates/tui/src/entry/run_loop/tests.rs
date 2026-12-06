use super::*;
use crate::app::effect::{UpdateControlAction, UpdateMode};
use crate::app::image_preview::PreviewMode;
use crate::app::runtime::MockRuntimeTx;
use crate::app::state::LogKind;
use crossterm::event::{KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::backend::TestBackend;
use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::mpsc;

type TestTerminal = Terminal<TestBackend>;

#[cfg(unix)]
mod remote;
#[cfg(unix)]
mod worktree;

#[derive(Debug, PartialEq, Eq)]
enum Step {
    Draw,
    Input,
    Sample,
    Effect(Effect),
}

struct TestIo {
    events: VecDeque<Event>,
    frames: Vec<String>,
    steps: Vec<Step>,
    now: Instant,
    resize_at_enter: bool,
    clipboard_error: Option<&'static str>,
    clipboard_import_start: Option<Result<&'static str, &'static str>>,
}

impl TestIo {
    fn new(events: impl IntoIterator<Item = Event>) -> Self {
        Self {
            events: events.into_iter().collect(),
            frames: Vec::new(),
            steps: Vec::new(),
            now: Instant::now(),
            resize_at_enter: false,
            clipboard_error: None,
            clipboard_import_start: None,
        }
    }

    fn run(&mut self, app: &mut AppState, lines: &[&str], initial: Option<&str>) -> MockRuntimeTx {
        let (sender, receiver) = mpsc::channel();
        for line in lines {
            sender.send((*line).into()).unwrap();
        }
        let mut terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
        let mut tx = MockRuntimeTx::default();
        run_loop(
            app,
            &mut terminal,
            ResolvedTerminalMode::Alternate,
            &mut LoopRuntime::Test(&receiver, &mut tx),
            &mut initial.map(str::to_owned),
            self,
        )
        .unwrap();
        assert!(self.events.is_empty());
        tx
    }
}

impl LoopIo<TestBackend> for TestIo {
    fn poll_event(
        &mut self,
        terminal: &mut TestTerminal,
        timeout: Duration,
    ) -> io::Result<Option<Event>> {
        assert_eq!(timeout, Duration::from_millis(50));
        self.steps.push(Step::Input);
        self.now += Duration::from_millis(50);
        let event = self.events.pop_front().expect("child should have exited");
        if self.resize_at_enter && matches!(&event, Event::Key(k) if k.code == KeyCode::Enter) {
            terminal.backend_mut().resize(99, 24);
        }
        Ok(Some(event))
    }

    fn child_exit(&mut self) -> Option<String> {
        self.events.is_empty().then(|| "exit status: 0".into())
    }

    fn now(&self) -> Instant {
        self.now
    }

    fn memory_sample(&mut self, _: Option<u32>) -> PerfMemorySample {
        self.steps.push(Step::Sample);
        PerfMemorySample::default()
    }

    #[cfg(unix)]
    fn refresh_for_worktree(
        &mut self,
        terminal: &mut TestTerminal,
        _: &AppState,
        next: &mut AppState,
    ) -> Result<(), Infallible> {
        if !next.terminal_uses_alternate_screen {
            let size = terminal.size()?;
            resize_inline_viewport(
                terminal,
                inline_viewport_height(next, size.width, size.height),
                |backend, _| backend.clone(),
            )?;
        }
        Ok(())
    }

    fn execute(
        &mut self,
        _: &mut TestTerminal,
        _: &mut AppState,
        effect: Effect,
    ) -> Option<LocalMsg> {
        let completion = match &effect {
            Effect::WriteClipboard { text } => {
                let result = self
                    .clipboard_error
                    .map_or_else(|| Ok(text.chars().count()), |msg| Err(msg.into()));
                Some(LocalMsg::ClipboardWritten {
                    result,
                    now: self.now(),
                })
            }
            Effect::StartClipboardImport => self.clipboard_import_start.map(|result| {
                LocalMsg::ClipboardImportStarted(result.map(str::to_owned).map_err(str::to_owned))
            }),
            _ => None,
        };
        self.steps.push(Step::Effect(effect));
        completion
    }

    fn synchronized_draw(
        &mut self,
        terminal: &mut TestTerminal,
        draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
    ) -> Result<DrawOutcome, Infallible> {
        self.steps.push(Step::Draw);
        let outcome = draw(terminal)?;
        self.frames.push(
            terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect(),
        );
        Ok(outcome)
    }

    fn synchronized_inline_rebuild_and_draw(
        &mut self,
        terminal: &mut TestTerminal,
        app: &mut AppState,
        inline_height: u16,
    ) -> Result<DrawOutcome, Infallible> {
        self.steps.push(Step::Draw);
        rebuild_inline_terminal_for_resize(
            terminal,
            inline_height,
            |_| Ok(()),
            |backend| {
                let size = backend.size().unwrap();
                TestBackend::new(size.width, size.height)
            },
        )?;
        app.reset_inline_scrollback_for_replay();
        let outcome = draw_frame(terminal, app, true)?;
        self.frames.push(
            terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect(),
        );
        Ok(outcome)
    }
}

fn key(code: KeyCode) -> Event {
    Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
}

fn ctrl_c() -> Event {
    Event::Key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL))
}

const CONFIRM: &str = r#"{"jsonrpc":"2.0","id":"confirm-1","method":"ui.confirm.request","params":{"title":"Phase five confirmation","message":"Proceed?"}}"#;

#[test]
fn pre_draw_tick_starts_initial_run_and_post_input_tick_follows_input() {
    let mut io = TestIo::new([key(KeyCode::Char('x'))]);
    let mut app = AppState {
        debug_perf_enabled: true,
        ..AppState::default()
    };
    let tx = io.run(&mut app, &[], Some("initial prompt"));
    assert_eq!(tx.sent[0]["method"], "run.start");
    assert!(io.frames[0].contains("initial prompt"));
    assert!(!io.frames[0].contains("❯ x"));
    assert_eq!(app.input.current(), "x");
    assert_eq!(
        io.steps,
        [Step::Draw, Step::Input, Step::Sample, Step::Draw]
    );
}

#[test]
fn release_preview_key_and_single_ctrl_c_skip_post_input_tick() {
    for kind in ["release", "preview", "ctrl-c"] {
        let mut app = AppState {
            debug_perf_enabled: true,
            ..AppState::default()
        };
        let event = match kind {
            "release" => Event::Key(KeyEvent::new_with_kind(
                KeyCode::Char('x'),
                KeyModifiers::NONE,
                KeyEventKind::Release,
            )),
            "preview" => {
                app.image_preview.mode = Some(PreviewMode::Small);
                key(KeyCode::Esc)
            }
            "ctrl-c" => {
                app.runtime_info.active_run_id = Some("active".into());
                ctrl_c()
            }
            _ => unreachable!(),
        };
        let mut io = TestIo::new([event]);
        app.run_status = Some("running".into());
        app.spinner_last_tick = io.now - Duration::from_millis(200);
        let tx = io.run(&mut app, &[], None);
        assert_eq!(io.steps, [Step::Draw, Step::Input, Step::Draw], "{kind}");
        assert_eq!(app.spinner_index, 0, "{kind} must skip PostInputTick");
        assert!(app.input.current().is_empty());
        assert!(!app.image_preview.is_open());
        assert_eq!(tx.sent.len(), usize::from(kind == "ctrl-c"));
    }
}

#[test]
fn blocked_paste_still_runs_post_input_tick() {
    let mut io = TestIo::new([Event::Paste("blocked".into())]);
    let mut app = AppState {
        debug_perf_enabled: true,
        ..AppState::default()
    };
    app.run_status = Some("running".into());
    app.spinner_last_tick = io.now - Duration::from_millis(200);
    let tx = io.run(&mut app, &[CONFIRM], None);
    assert_eq!(
        io.steps,
        [
            Step::Draw,
            Step::Draw,
            Step::Input,
            Step::Sample,
            Step::Draw
        ]
    );
    assert_eq!(
        app.spinner_index, 1,
        "blocked paste must run PostInputTick and advance spinner"
    );
    assert!(app.input.current().is_empty());
    assert!(tx.sent.is_empty());
}

#[test]
fn confirm_is_drawn_on_second_frame_before_the_first_input() {
    let mut io = TestIo::new([key(KeyCode::Char('y'))]);
    let mut app = AppState::default();
    let tx = io.run(&mut app, &[CONFIRM], None);
    assert_eq!(io.steps, [Step::Draw, Step::Draw, Step::Input, Step::Draw]);
    assert!(!io.frames[0].contains("Phase five confirmation"));
    assert!(io.frames[1].contains("Phase five confirmation"));
    assert!(!io.frames[2].contains("Phase five confirmation"));
    assert_eq!(
        tx.sent,
        [
            serde_json::json!({"jsonrpc":"2.0","id":"confirm-1","result":{"ok":true,"remember":false}})
        ]
    );
}

#[test]
fn confirm_promotion_with_child_exit_draws_twice_and_logs_exit_once() {
    let mut io = TestIo::new([]);
    let mut app = AppState {
        enable_debug_print: true,
        ..AppState::default()
    };
    let tx = io.run(&mut app, &[CONFIRM], None);
    assert_eq!(io.steps, [Step::Draw, Step::Draw]);
    assert!(tx.sent.is_empty());
    let exit_logs = app
        .log
        .iter()
        .filter(|line| line.plain_text() == "runtime exited: exit status: 0")
        .count();
    assert_eq!(exit_logs, 1);
    assert!(io.frames[1].contains("Phase five confirmation"));
    assert!(io.frames[1].contains("runtime exited: exit status: 0"));
}

#[test]
fn runtime_exit_draws_final_frame_and_second_ctrl_c_exits_without_drawing() {
    let mut io = TestIo::new([]);
    let mut app = AppState {
        enable_debug_print: true,
        ..AppState::default()
    };
    io.run(&mut app, &[], None);
    assert_eq!(io.steps, [Step::Draw]);
    assert!(io.frames[0].contains("runtime exited: exit status: 0"));

    let mut io = TestIo::new([ctrl_c(), ctrl_c()]);
    app.runtime_info.active_run_id = Some("active".into());
    let tx = io.run(&mut app, &[], None);
    assert_eq!(io.steps, [Step::Draw, Step::Input, Step::Draw, Step::Input]);
    assert_eq!(tx.sent.len(), 1);
    assert_eq!(tx.sent[0]["method"], "run.cancel");
    assert_eq!(app.log.last().unwrap().plain_text(), "Force quitting...");
    assert!(io.frames.iter().all(|f| !f.contains("Force quitting")));
}

#[test]
fn update_picker_requires_a_drawn_choice_in_the_current_size() {
    for resized in [false, true] {
        let mut app = AppState {
            update_control_launcher: self_update::LauncherPaths::new(
                std::env::temp_dir().join("node"),
                Some(std::env::temp_dir().join("cli")),
            ),
            ..AppState::default()
        };
        app.overlays.local_panel = Some(LocalPanel::UpdatePicker(self_update::startup_picker()));
        let mut io = TestIo::new([key(KeyCode::Enter)]);
        io.resize_at_enter = resized;
        let tx = io.run(&mut app, &[], None);
        assert!(tx.sent.is_empty());
        assert!(app.pending_update_control.is_none());
        assert_eq!(app.overlays.local_panel.is_some(), resized);
        let saves = io
            .steps
            .iter()
            .filter(|step| {
                **step
                    == Step::Effect(Effect::StartUpdateControl(UpdateControlAction::Save(
                        UpdateMode::Notify,
                    )))
            })
            .count();
        assert_eq!(saves, usize::from(!resized));
    }
}

#[test]
fn resize_message_clears_drawn_choice_and_selection_before_the_next_draw() {
    let mut app = AppState::default();
    let mut tx = MockRuntimeTx::default();
    app.overlays.local_panel = Some(LocalPanel::UpdatePicker(self_update::startup_picker()));
    app.render_state.drawn_update_choice = Some(("local:startup:update-mode".into(), 0));
    let now = Instant::now();
    app.set_selection_notice("old selection", now);
    let input = |event| {
        Msg::Terminal(TerminalInput {
            event,
            now,
            startup_pending: false,
            owned_selection_enabled: true,
            frame_dirty: false,
            update_choice_size_matches: true,
        })
    };
    assert!(update(&mut app, input(Event::Resize(99, 24)), &mut tx).needs_redraw);
    assert!(app.render_state.drawn_update_choice.is_none());
    assert!(app.selection_notice.is_none());
    assert!(update(&mut app, input(key(KeyCode::Enter)), &mut tx)
        .effects
        .is_empty());
    assert!(app.overlays.local_panel.is_some());
    assert!(tx.sent.is_empty());
}

#[test]
fn f2_synchronizes_mouse_capture_before_draw_and_alt_v_requests_import() {
    use crate::app::state::input::attachments::make_attachment_token;

    for outcome in [Ok("paste-1"), Err("clipboard empty")] {
        let mut io = TestIo::new([
            key(KeyCode::F(2)),
            Event::Key(KeyEvent::new(KeyCode::Char('v'), KeyModifiers::ALT)),
        ]);
        io.clipboard_import_start = Some(outcome);
        let mut app = AppState {
            mouse_capture_enabled: true,
            debug_perf_enabled: true,
            ..AppState::default()
        };
        let tx = io.run(&mut app, &[], None);
        assert_eq!(
            io.steps,
            [
                Step::Draw,
                Step::Input,
                Step::Sample,
                Step::Effect(Effect::SetMouseCapture(false)),
                Step::Draw,
                Step::Input,
                Step::Effect(Effect::StartClipboardImport),
                Step::Draw,
            ]
        );
        assert!(!app.mouse_capture_enabled);
        assert!(tx.sent.is_empty());
        match outcome {
            Ok(marker) => assert_eq!(
                app.input.current(),
                make_attachment_token(&app.composer_nonce, marker)
            ),
            Err(message) => {
                assert!(app.input.current().is_empty());
                assert!(app.log.iter().any(|line| line.plain_text() == message));
            }
        }
    }
}

#[test]
fn owned_selection_copy_requests_clipboard_write_and_applies_result() {
    let mouse = |kind, column| {
        Event::Mouse(MouseEvent {
            kind,
            column,
            row: 0,
            modifiers: KeyModifiers::NONE,
        })
    };
    for error in [None, Some("no clipboard")] {
        let mut app = AppState {
            mouse_capture_enabled: true,
            ..AppState::default()
        };
        app.push_line(LogKind::Assistant, "selectable transcript");
        let mut io = TestIo::new([
            mouse(MouseEventKind::Down(MouseButton::Left), 0),
            mouse(MouseEventKind::Up(MouseButton::Left), 9),
            Event::Key(KeyEvent::new_with_kind(
                KeyCode::Char('x'),
                KeyModifiers::NONE,
                KeyEventKind::Release,
            )),
        ]);
        io.clipboard_error = error;
        let tx = io.run(&mut app, &[], None);
        let text = io
            .steps
            .iter()
            .find_map(|step| match step {
                Step::Effect(Effect::WriteClipboard { text }) => Some(text),
                _ => None,
            })
            .expect("clipboard effect");
        assert_eq!(text, "selectable");
        let expected = error.map_or("Copied 10 chars".into(), |e| format!("Copy failed: {e}"));
        assert!(io.frames[2].contains(&expected), "{}", io.frames[2]);
        assert!(tx.sent.is_empty());
    }
}

#[test]
fn wake_hub_coalesces_runtime_notifications_and_wakes_immediately() {
    let hub = WakeHub::new();
    let notifier = hub.runtime_notifier();

    // Multiple runtime lines before poll coalesce to a single WakeEvent::Runtime.
    notifier();
    notifier();
    notifier();
    assert!(matches!(hub.rx.try_recv(), Ok(WakeEvent::Runtime)));
    assert!(hub.rx.try_recv().is_err());

    // Clearing pending allows the next arrival to wake immediately.
    hub.runtime_pending.store(false, Ordering::Release);
    let started = Instant::now();
    let bg_notifier = Arc::clone(&notifier);
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(5));
        bg_notifier();
    });
    let woken = hub.rx.recv_timeout(Duration::from_millis(500));
    assert!(matches!(woken, Ok(WakeEvent::Runtime)));
    assert!(
        started.elapsed() < Duration::from_millis(100),
        "runtime arrival must wake well before the 500ms timeout"
    );
}

#[test]
fn secret_prompt_suppresses_key_trace_formatting() {
    use crate::app::state::{InputState, PromptDialogState, PromptSlot};

    let mut app = AppState::default();
    let event = Event::Key(KeyEvent::new(KeyCode::Char('s'), KeyModifiers::NONE));
    assert!(format_key_trace_line(&app, &event).is_some());

    app.overlays.runtime_dialogs.prompt = Some(PromptSlot {
        state: PromptDialogState {
            id: "req-secret".into(),
            title: "API key".into(),
            message: "Enter key".into(),
            multiline: false,
            secret: true,
        },
        input: InputState::default(),
    });
    assert_eq!(format_key_trace_line(&app, &event), None);

    app.overlays.runtime_dialogs.prompt = Some(PromptSlot {
        state: PromptDialogState {
            id: "req-plain".into(),
            title: "Name".into(),
            message: "Enter name".into(),
            multiline: false,
            secret: false,
        },
        input: InputState::default(),
    });
    assert!(format_key_trace_line(&app, &event).is_some());
}

#[test]
fn clipboard_worker_serializes_writes_in_fifo_order() {
    let (tx, rx) = mpsc::channel::<String>();
    let (wake_tx, wake_rx) = mpsc::channel::<WakeEvent>();
    let observed = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let observed_writer = Arc::clone(&observed);
    let handle = spawn_clipboard_worker(rx, wake_tx, move |text| {
        observed_writer.lock().unwrap().push(text.to_string());
        Ok(text.chars().count())
    })
    .expect("spawn clipboard worker");

    tx.send("first".into()).unwrap();
    tx.send("second".into()).unwrap();
    tx.send("third".into()).unwrap();
    drop(tx);
    handle.join().unwrap();

    assert_eq!(*observed.lock().unwrap(), vec!["first", "second", "third"]);
    let counts: Vec<usize> = wake_rx
        .try_iter()
        .filter_map(|event| match event {
            WakeEvent::ClipboardWritten(Ok(count)) => Some(count),
            _ => None,
        })
        .collect();
    assert_eq!(counts, vec![5, 6, 5]);
}

struct InlineResizeTestIo {
    events: VecDeque<(Duration, Option<Event>)>,
    now: Instant,
    draws: usize,
    rebuilds: usize,
}

impl InlineResizeTestIo {
    fn new(events: impl IntoIterator<Item = (Duration, Option<Event>)>) -> Self {
        Self {
            events: events.into_iter().collect(),
            now: Instant::now(),
            draws: 0,
            rebuilds: 0,
        }
    }
}

impl LoopIo<TestBackend> for InlineResizeTestIo {
    fn poll_event(
        &mut self,
        terminal: &mut TestTerminal,
        timeout: Duration,
    ) -> io::Result<Option<Event>> {
        assert!(timeout <= EVENT_POLL_TIMEOUT);
        let Some((advance, event)) = self.events.pop_front() else {
            return Ok(None);
        };
        self.now += advance;
        if let Some(Event::Resize(w, h)) = event {
            terminal.backend_mut().resize(w, h);
        }
        Ok(event)
    }

    fn child_exit(&mut self) -> Option<String> {
        self.events.is_empty().then(|| "exit status: 0".into())
    }

    fn now(&self) -> Instant {
        self.now
    }

    fn execute(&mut self, _: &mut TestTerminal, _: &mut AppState, _: Effect) -> Option<LocalMsg> {
        None
    }

    fn synchronized_draw(
        &mut self,
        terminal: &mut TestTerminal,
        draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
    ) -> Result<DrawOutcome, Infallible> {
        self.draws += 1;
        draw(terminal)
    }

    fn synchronized_inline_rebuild_and_draw(
        &mut self,
        terminal: &mut TestTerminal,
        app: &mut AppState,
        inline_height: u16,
    ) -> Result<DrawOutcome, Infallible> {
        self.rebuilds += 1;
        rebuild_inline_terminal_for_resize(
            terminal,
            inline_height,
            |_| Ok(()),
            |backend| {
                let size = backend.size().unwrap();
                TestBackend::new(size.width, size.height)
            },
        )?;
        app.reset_inline_scrollback_for_replay();
        draw_frame(terminal, app, true)
    }
}

fn buffer_lines_as_strings(buffer: &ratatui::buffer::Buffer) -> Vec<String> {
    (0..buffer.area.height)
        .map(|y| {
            (0..buffer.area.width)
                .map(|x| buffer[(x, y)].symbol())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .collect()
}

#[test]
fn inline_resize_burst_debounces_and_replays_cleanly_without_duplicates() {
    use ratatui::{TerminalOptions, Viewport};

    let mut app = AppState::default();
    for i in 0..24 {
        app.push_line(
            LogKind::Assistant,
            format!("ITEM-{i:02}: alpha beta gamma delta epsilon zeta"),
        );
    }
    let initial_height = inline_viewport_height(&mut app, 60, 24);
    let mut terminal = Terminal::with_options(
        TestBackend::new(60, 24),
        TerminalOptions {
            viewport: Viewport::Inline(initial_height),
        },
    )
    .unwrap();
    let (_sender, receiver) = mpsc::channel::<String>();
    let mut tx = MockRuntimeTx::default();

    // Drag narrower across 5 rapid resize events (10ms apart), then settle (90ms).
    let mut io = InlineResizeTestIo::new([
        (Duration::from_millis(10), Some(Event::Resize(55, 24))),
        (Duration::from_millis(10), Some(Event::Resize(50, 24))),
        (Duration::from_millis(10), Some(Event::Resize(44, 24))),
        (Duration::from_millis(10), Some(Event::Resize(38, 24))),
        (Duration::from_millis(10), Some(Event::Resize(32, 36))),
        (Duration::from_millis(90), None),
        (Duration::from_millis(10), None),
    ]);

    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Inline,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    // Initial draw + one final rebuild after the 5-event drag settles (plus exit draw).
    assert_eq!(io.rebuilds, 1);
    assert_eq!(terminal.get_frame().area().height, 18);

    let mut all_lines = buffer_lines_as_strings(terminal.backend().scrollback());
    all_lines.extend(buffer_lines_as_strings(terminal.backend().buffer()));
    let joined = all_lines.join("\n");
    for i in 0..24 {
        let marker = format!("ITEM-{i:02}:");
        assert_eq!(
            joined.matches(&marker).count(),
            1,
            "expected {marker} exactly once after inline resize replay:\n{joined}"
        );
    }
}

#[test]
fn inline_resize_debounce_flushes_immediately_on_key_input() {
    use ratatui::{TerminalOptions, Viewport};

    let mut app = AppState::default();
    app.push_line(LogKind::Assistant, "LINE-00: hello world");
    let mut terminal = Terminal::with_options(
        TestBackend::new(60, 24),
        TerminalOptions {
            viewport: Viewport::Inline(12),
        },
    )
    .unwrap();
    let (_sender, receiver) = mpsc::channel::<String>();
    let mut tx = MockRuntimeTx::default();

    struct KeyFlushIo {
        events: VecDeque<(Duration, Option<Event>)>,
        now: Instant,
        rebuilds: usize,
        rebuilds_seen_at_followup_poll: Option<usize>,
    }

    impl LoopIo<TestBackend> for KeyFlushIo {
        fn poll_event(
            &mut self,
            terminal: &mut TestTerminal,
            timeout: Duration,
        ) -> io::Result<Option<Event>> {
            assert!(timeout <= EVENT_POLL_TIMEOUT);
            let Some((advance, event)) = self.events.pop_front() else {
                return Ok(None);
            };
            self.now += advance;
            if event.is_none() && self.rebuilds_seen_at_followup_poll.is_none() {
                self.rebuilds_seen_at_followup_poll = Some(self.rebuilds);
            }
            if let Some(Event::Resize(w, h)) = event {
                terminal.backend_mut().resize(w, h);
            }
            Ok(event)
        }
        fn child_exit(&mut self) -> Option<String> {
            self.events.is_empty().then(|| "exit status: 0".into())
        }
        fn now(&self) -> Instant {
            self.now
        }
        fn execute(
            &mut self,
            _: &mut TestTerminal,
            _: &mut AppState,
            _: Effect,
        ) -> Option<LocalMsg> {
            None
        }
        fn synchronized_draw(
            &mut self,
            terminal: &mut TestTerminal,
            draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
        ) -> Result<DrawOutcome, Infallible> {
            draw(terminal)
        }
        fn synchronized_inline_rebuild_and_draw(
            &mut self,
            terminal: &mut TestTerminal,
            app: &mut AppState,
            inline_height: u16,
        ) -> Result<DrawOutcome, Infallible> {
            self.rebuilds += 1;
            rebuild_inline_terminal_for_resize(
                terminal,
                inline_height,
                |_| Ok(()),
                |backend| {
                    let size = backend.size().unwrap();
                    TestBackend::new(size.width, size.height)
                },
            )?;
            app.reset_inline_scrollback_for_replay();
            draw_frame(terminal, app, true)
        }
    }

    // Key arrives only 10ms after Resize (before 80ms debounce). Follow-up poll
    // (still well before 80ms and before exit) must observe the rebuild already ran.
    let mut io = KeyFlushIo {
        events: VecDeque::from([
            (Duration::from_millis(10), Some(Event::Resize(48, 30))),
            (
                Duration::from_millis(10),
                Some(Event::Key(KeyEvent::new(
                    KeyCode::Char('a'),
                    KeyModifiers::NONE,
                ))),
            ),
            (Duration::from_millis(10), None),
            (Duration::from_millis(10), None),
        ]),
        now: Instant::now(),
        rebuilds: 0,
        rebuilds_seen_at_followup_poll: None,
    };

    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Inline,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert_eq!(io.rebuilds_seen_at_followup_poll, Some(1));
    assert_eq!(io.rebuilds, 1);
    assert_eq!(app.input.current(), "a");
    assert_eq!(terminal.get_frame().area().height, 15);
}

#[test]
fn approval_pick_arriving_during_resize_debounce_cannot_confirm_before_being_drawn() {
    use ratatui::{TerminalOptions, Viewport};

    let mut app = AppState::default();
    let mut terminal = Terminal::with_options(
        TestBackend::new(80, 24),
        TerminalOptions {
            viewport: Viewport::Inline(12),
        },
    )
    .unwrap();
    let (sender, receiver) = mpsc::channel::<String>();
    let mut tx = MockRuntimeTx::default();

    struct ApprovalDuringDebounceIo {
        step: usize,
        now: Instant,
        sender: mpsc::Sender<String>,
        rebuilds: usize,
        dialog_open_at_rebuild: Option<bool>,
    }

    impl LoopIo<TestBackend> for ApprovalDuringDebounceIo {
        fn poll_event(
            &mut self,
            terminal: &mut TestTerminal,
            _: Duration,
        ) -> io::Result<Option<Event>> {
            self.now += Duration::from_millis(10);
            let step = self.step;
            self.step += 1;
            match step {
                0 => {
                    // Start inline resize debounce (80ms) and simultaneously deliver an
                    // approval pick (`approval: true`) before the rebuilt screen has drawn.
                    terminal.backend_mut().resize(70, 24);
                    self.sender
                        .send(
                            serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": "approval-during-resize",
                                "method": "ui.pick.request",
                                "params": {
                                    "title": "Run worktree setup?",
                                    "approval": true,
                                    "items": [
                                        { "id": "run_once", "label": "Run once" },
                                        { "id": "deny", "label": "Deny" }
                                    ]
                                }
                            })
                            .to_string(),
                        )
                        .unwrap();
                    Ok(Some(Event::Resize(70, 24)))
                }
                1 => {
                    // Stale Enter aimed at the previous screen arrives while the approval
                    // pick has not been rendered yet: MUST NOT confirm, only flush redraw.
                    Ok(Some(Event::Key(KeyEvent::new(
                        KeyCode::Enter,
                        KeyModifiers::NONE,
                    ))))
                }
                2 => {
                    // Now the approval dialog IS rendered; second Enter confirms it.
                    Ok(Some(Event::Key(KeyEvent::new(
                        KeyCode::Enter,
                        KeyModifiers::NONE,
                    ))))
                }
                _ => Ok(None),
            }
        }
        fn child_exit(&mut self) -> Option<String> {
            (self.step > 3).then(|| "exit status: 0".into())
        }
        fn now(&self) -> Instant {
            self.now
        }
        fn execute(
            &mut self,
            _: &mut TestTerminal,
            _: &mut AppState,
            _: Effect,
        ) -> Option<LocalMsg> {
            None
        }
        fn synchronized_draw(
            &mut self,
            terminal: &mut TestTerminal,
            draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
        ) -> Result<DrawOutcome, Infallible> {
            draw(terminal)
        }
        fn synchronized_inline_rebuild_and_draw(
            &mut self,
            terminal: &mut TestTerminal,
            app: &mut AppState,
            inline_height: u16,
        ) -> Result<DrawOutcome, Infallible> {
            self.rebuilds += 1;
            // After the 1st (stale) Enter flushed the debounce, the approval pick
            // MUST still be open (not yet confirmed) when the rebuild draws it!
            self.dialog_open_at_rebuild = Some(app.overlays.runtime_dialogs.pick.is_some());
            rebuild_inline_terminal_for_resize(
                terminal,
                inline_height,
                |_| Ok(()),
                |backend| {
                    let size = backend.size().unwrap();
                    TestBackend::new(size.width, size.height)
                },
            )?;
            app.reset_inline_scrollback_for_replay();
            draw_frame(terminal, app, true)
        }
    }

    let mut io = ApprovalDuringDebounceIo {
        step: 0,
        now: Instant::now(),
        sender,
        rebuilds: 0,
        dialog_open_at_rebuild: None,
    };
    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Inline,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert_eq!(io.rebuilds, 1);
    assert_eq!(
        io.dialog_open_at_rebuild,
        Some(true),
        "first Enter during debounce must not confirm before the approval dialog is drawn"
    );
    let replies: Vec<_> = tx
        .sent
        .iter()
        .filter(|value| value["id"] == "approval-during-resize")
        .collect();
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["result"]["ids"], serde_json::json!(["run_once"]));
}

#[test]
fn title_only_approval_pick_on_tiny_viewport_cannot_confirm_on_enter() {
    use ratatui::{TerminalOptions, Viewport};

    let mut app = AppState::default();
    let mut tx = MockRuntimeTx::default();
    let request = crate::app::runtime::parse_runtime_output(
        &serde_json::json!({
            "jsonrpc": "2.0",
            "id": "tiny-approval",
            "method": "ui.pick.request",
            "params": {
                "title": "Run worktree setup?",
                "approval": true,
                "items": [
                    { "id": "run_once", "label": "Run once" },
                    { "id": "deny", "label": "Deny" }
                ]
            }
        })
        .to_string(),
    );
    let _ = update(&mut app, Msg::Runtime(request), &mut tx);

    // Height 7: chrome (run 2 + status 1 + input 3) leaves only 1 panel line -> title only,
    // no selected option row is visible.
    let mut terminal = Terminal::with_options(
        TestBackend::new(60, 7),
        TerminalOptions {
            viewport: Viewport::Inline(7),
        },
    )
    .unwrap();
    draw_frame(&mut terminal, &mut app, true).unwrap();
    assert!(
        app.render_state.drawn_approval_pick.is_none(),
        "title-only approval panel must not mark selected option as drawn"
    );

    let _ = update(
        &mut app,
        Msg::Terminal(TerminalInput {
            event: Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
            now: Instant::now(),
            startup_pending: false,
            owned_selection_enabled: false,
            frame_dirty: false,
            update_choice_size_matches: true,
        }),
        &mut tx,
    );
    assert!(
        app.overlays.runtime_dialogs.pick.is_some(),
        "Enter must not confirm when the selected approval option was never drawn"
    );
    assert!(tx.sent.is_empty());

    // Narrow viewport where `Run once (unsandboxed)` is truncated to `> R...`:
    // full label is not visible, so Enter must still not confirm.
    let mut narrow_app = AppState::default();
    let narrow_req = crate::app::runtime::parse_runtime_output(
        &serde_json::json!({
            "jsonrpc": "2.0",
            "id": "narrow-approval",
            "method": "ui.pick.request",
            "params": {
                "title": "Allow command",
                "approval": true,
                "items": [
                    { "id": "run_host", "label": "Run once (unsandboxed)" },
                    { "id": "deny", "label": "Deny" }
                ]
            }
        })
        .to_string(),
    );
    let _ = update(&mut narrow_app, Msg::Runtime(narrow_req), &mut tx);
    let mut narrow_terminal = Terminal::with_options(
        TestBackend::new(14, 12),
        TerminalOptions {
            viewport: Viewport::Inline(12),
        },
    )
    .unwrap();
    draw_frame(&mut narrow_terminal, &mut narrow_app, true).unwrap();
    assert!(
        narrow_app.render_state.drawn_approval_pick.is_none(),
        "truncated approval label must not mark selected option as drawn"
    );
}

#[test]
fn mid_draw_inline_resize_schedules_clean_rebuild() {
    use ratatui::{TerminalOptions, Viewport};

    let mut app = AppState::default();
    app.push_line(LogKind::Assistant, "MID-DRAW: text line");
    let mut terminal = Terminal::with_options(
        TestBackend::new(60, 24),
        TerminalOptions {
            viewport: Viewport::Inline(12),
        },
    )
    .unwrap();
    let (_sender, receiver) = mpsc::channel::<String>();
    let mut tx = MockRuntimeTx::default();

    struct MidDrawResizeIo {
        step: usize,
        now: Instant,
        injected_mid_draw_resize: bool,
        rebuilds: usize,
    }

    impl LoopIo<TestBackend> for MidDrawResizeIo {
        fn poll_event(&mut self, _: &mut TestTerminal, _: Duration) -> io::Result<Option<Event>> {
            self.now += Duration::from_millis(90);
            self.step += 1;
            Ok(None)
        }
        fn child_exit(&mut self) -> Option<String> {
            (self.step >= 3).then(|| "exit status: 0".into())
        }
        fn now(&self) -> Instant {
            self.now
        }
        fn execute(
            &mut self,
            _: &mut TestTerminal,
            _: &mut AppState,
            _: Effect,
        ) -> Option<LocalMsg> {
            None
        }
        fn synchronized_draw(
            &mut self,
            terminal: &mut TestTerminal,
            draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
        ) -> Result<DrawOutcome, Infallible> {
            let outcome = draw(terminal)?;
            if !self.injected_mid_draw_resize {
                self.injected_mid_draw_resize = true;
                terminal.backend_mut().resize(42, 34);
            }
            Ok(outcome)
        }
        fn synchronized_inline_rebuild_and_draw(
            &mut self,
            terminal: &mut TestTerminal,
            app: &mut AppState,
            inline_height: u16,
        ) -> Result<DrawOutcome, Infallible> {
            self.rebuilds += 1;
            rebuild_inline_terminal_for_resize(
                terminal,
                inline_height,
                |_| Ok(()),
                |backend| {
                    let size = backend.size().unwrap();
                    TestBackend::new(size.width, size.height)
                },
            )?;
            app.reset_inline_scrollback_for_replay();
            draw_frame(terminal, app, true)
        }
    }

    let mut io = MidDrawResizeIo {
        step: 0,
        now: Instant::now(),
        injected_mid_draw_resize: false,
        rebuilds: 0,
    };
    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Inline,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert_eq!(io.rebuilds, 1);
    assert_eq!(terminal.get_frame().area().width, 42);
    assert_eq!(terminal.get_frame().area().height, 17);
}

#[test]
fn silent_inline_size_change_rebuilds_cleanly_without_resize_event() {
    use ratatui::{TerminalOptions, Viewport};

    let mut app = AppState::default();
    for i in 0..20 {
        app.push_line(LogKind::Assistant, format!("ROW-{i:02}: content line"));
    }
    let mut terminal = Terminal::with_options(
        TestBackend::new(60, 24),
        TerminalOptions {
            viewport: Viewport::Inline(12),
        },
    )
    .unwrap();
    let (_sender, receiver) = mpsc::channel::<String>();
    let mut tx = MockRuntimeTx::default();

    struct SilentResizeIo {
        done: bool,
        now: Instant,
        rebuilds: usize,
    }

    impl LoopIo<TestBackend> for SilentResizeIo {
        fn poll_event(
            &mut self,
            terminal: &mut TestTerminal,
            _: Duration,
        ) -> io::Result<Option<Event>> {
            self.now += Duration::from_millis(50);
            if !self.done {
                self.done = true;
                // Simulate terminal shrinking without emitting Event::Resize,
                // followed by a keypress that triggers redraw.
                terminal.backend_mut().resize(36, 36);
                return Ok(Some(Event::Key(KeyEvent::new(
                    KeyCode::Char('x'),
                    KeyModifiers::NONE,
                ))));
            }
            Ok(None)
        }
        fn child_exit(&mut self) -> Option<String> {
            self.done.then(|| "exit status: 0".into())
        }
        fn now(&self) -> Instant {
            self.now
        }
        fn execute(
            &mut self,
            _: &mut TestTerminal,
            _: &mut AppState,
            _: Effect,
        ) -> Option<LocalMsg> {
            None
        }
        fn synchronized_draw(
            &mut self,
            terminal: &mut TestTerminal,
            draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
        ) -> Result<DrawOutcome, Infallible> {
            draw(terminal)
        }
        fn synchronized_inline_rebuild_and_draw(
            &mut self,
            terminal: &mut TestTerminal,
            app: &mut AppState,
            inline_height: u16,
        ) -> Result<DrawOutcome, Infallible> {
            self.rebuilds += 1;
            rebuild_inline_terminal_for_resize(
                terminal,
                inline_height,
                |_| Ok(()),
                |backend| {
                    let size = backend.size().unwrap();
                    TestBackend::new(size.width, size.height)
                },
            )?;
            app.reset_inline_scrollback_for_replay();
            draw_frame(terminal, app, true)
        }
    }

    let mut io = SilentResizeIo {
        done: false,
        now: Instant::now(),
        rebuilds: 0,
    };
    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Inline,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert_eq!(io.rebuilds, 1);
    assert_eq!(terminal.get_frame().area().height, 18);
    assert_eq!(app.input.current(), "x");
}

#[test]
fn terminal_disconnect_exits_run_loop_cleanly_without_waiting_for_runtime_exit() {
    struct DisconnectIo {
        disconnected: bool,
        polls: usize,
        draws: usize,
        now: Instant,
    }

    impl LoopIo<TestBackend> for DisconnectIo {
        fn terminal_disconnected(&self) -> bool {
            self.disconnected
        }

        fn poll_event(&mut self, _: &mut TestTerminal, _: Duration) -> io::Result<Option<Event>> {
            self.polls += 1;
            self.disconnected = true;
            Ok(None)
        }

        fn now(&self) -> Instant {
            self.now
        }

        fn execute(
            &mut self,
            _: &mut TestTerminal,
            _: &mut AppState,
            _: Effect,
        ) -> Option<LocalMsg> {
            None
        }

        fn synchronized_draw(
            &mut self,
            terminal: &mut TestTerminal,
            draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
        ) -> Result<DrawOutcome, Infallible> {
            self.draws += 1;
            draw(terminal)
        }

        fn synchronized_inline_rebuild_and_draw(
            &mut self,
            terminal: &mut TestTerminal,
            app: &mut AppState,
            _: u16,
        ) -> Result<DrawOutcome, Infallible> {
            draw_frame(terminal, app, true)
        }
    }

    let mut app = AppState::default();
    let (_sender, receiver) = mpsc::channel();
    let mut tx = MockRuntimeTx::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    let mut io = DisconnectIo {
        disconnected: false,
        polls: 0,
        draws: 0,
        now: Instant::now(),
    };

    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Alternate,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert_eq!(io.polls, 1);
    assert_eq!(io.draws, 1);
}

#[test]
fn terminal_disconnect_waits_for_earlier_buffered_terminal_events_in_fifo_order() {
    struct QueuedDisconnectIo {
        queue: TerminalWakeQueue,
        draws: usize,
        now: Instant,
    }

    impl LoopIo<TestBackend> for QueuedDisconnectIo {
        fn terminal_disconnected(&self) -> bool {
            self.queue.is_disconnected()
        }

        fn terminal_output_disconnected(&self) -> bool {
            self.queue.is_peer_disconnected()
        }

        fn poll_local_completions(&mut self) -> Vec<LocalMsg> {
            self.queue.advance_disconnect_if_front();
            Vec::new()
        }

        fn poll_event(&mut self, _: &mut TestTerminal, _: Duration) -> io::Result<Option<Event>> {
            self.queue.pop_next().unwrap_or(Ok(None))
        }

        fn now(&self) -> Instant {
            self.now
        }

        fn execute(
            &mut self,
            _: &mut TestTerminal,
            _: &mut AppState,
            _: Effect,
        ) -> Option<LocalMsg> {
            None
        }

        fn synchronized_draw(
            &mut self,
            terminal: &mut TestTerminal,
            draw: impl FnOnce(&mut TestTerminal) -> Result<DrawOutcome, Infallible>,
        ) -> Result<DrawOutcome, Infallible> {
            self.draws += 1;
            draw(terminal)
        }

        fn synchronized_inline_rebuild_and_draw(
            &mut self,
            terminal: &mut TestTerminal,
            app: &mut AppState,
            _: u16,
        ) -> Result<DrawOutcome, Infallible> {
            self.draws += 1;
            draw_frame(terminal, app, true)
        }
    }

    let mut queue = TerminalWakeQueue::default();
    queue.push_event(Ok(key(KeyCode::Char('a'))));
    queue.push_event(Ok(key(KeyCode::Char('b'))));
    queue.push_disconnected();
    queue.advance_disconnect_if_front();
    assert!(queue.is_peer_disconnected());
    assert!(
        !queue.is_disconnected(),
        "disconnect sentinel must not overtake buffered input events"
    );

    let mut app = AppState::default();
    let (_sender, receiver) = mpsc::channel();
    let mut tx = MockRuntimeTx::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    let mut io = QueuedDisconnectIo {
        queue,
        draws: 0,
        now: Instant::now(),
    };

    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Alternate,
        &mut LoopRuntime::Test(&receiver, &mut tx),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert_eq!(
        io.draws, 0,
        "draws must be skipped once peer has disconnected"
    );
    assert_eq!(app.input.current(), "ab");
    assert!(io.queue.is_disconnected());
}
