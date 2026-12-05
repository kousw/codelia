use super::*;
use crate::app::handlers::image_preview::handle_command;
use crate::app::image_preview::tests::settle;
use crate::app::runtime::host::tests::Fixture;
use crate::app::runtime::parse_runtime_output;
use crate::app::state::worktree::WorktreeOpenState;
use crate::app::PendingRpcSlot;
use ratatui::layout::Size;
use ratatui::{TerminalOptions, Viewport};

fn request(fixture: &Fixture) -> WorktreeOpenState {
    WorktreeOpenState::Requested {
        entry: Box::new(fixture.entry()),
        primary_root: Some(fixture.root.to_str().unwrap().into()),
    }
}

#[test]
fn promotion_in_both_terminal_modes_resets_the_loop_and_delivers_candidate_startup_messages() {
    for mode in [
        ResolvedTerminalMode::Alternate,
        ResolvedTerminalMode::Inline,
    ] {
        let fixture = Fixture::new();
        let mut runtime = fixture.host("ok");
        let original_pid = runtime.child_pid();
        let mut app = AppState {
            terminal_uses_alternate_screen: mode.uses_alternate_screen(),
            active_checkout_root: fixture.root.clone(),
            worktree_open: request(&fixture),
            ..AppState::default()
        };
        app.runtime_info.session_id = Some("old-session".into());
        app.input.insert_str("old draft");
        app.push_line(LogKind::Status, "old transcript");
        app.render_state.committed.line = 1;
        app.image_preview.policy.kitty_id = mode.uses_alternate_screen().then_some(41);

        assert!(worktree_switch::poll(&mut app, &mut runtime, None, false).is_none());
        assert!(matches!(app.worktree_open, WorktreeOpenState::Opening));
        let preflight = runtime
            .active_parts()
            .0
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        let RuntimeMsg::RpcResponse(response) = parse_runtime_output(&preflight) else {
            panic!("missing task.list preflight response");
        };
        let mut promotion = worktree_switch::poll(&mut app, &mut runtime, Some(response), false);
        let deadline = Instant::now() + Duration::from_secs(3);
        while promotion.is_none() {
            assert!(Instant::now() < deadline, "checkout promotion stalled");
            thread::sleep(Duration::from_millis(5));
            promotion = worktree_switch::poll(&mut app, &mut runtime, None, false);
        }

        let mut io = TestIo::new([]);
        let mut state = LoopState {
            needs_redraw: false,
            exit: ExitAction::DrawThenExit,
            pending_mouse_capture: Some(Effect::SetMouseCapture(true)),
            update_choice_size: Some(Size::new(20, 10)),
            inline_resize_debounce_until: None,
            inline_rebuild_pending: false,
            last_inline_size: None,
            last_memory_sample_at: io.now,
            was_debug_perf_enabled: true,
        };
        let viewport = if mode.uses_inline_scrollback() {
            Viewport::Inline(1)
        } else {
            Viewport::Fullscreen
        };
        let mut terminal =
            Terminal::with_options(TestBackend::new(80, 24), TerminalOptions { viewport }).unwrap();
        state
            .promote(
                &mut terminal,
                &mut app,
                mode,
                &mut io,
                &mut runtime,
                promotion.unwrap(),
            )
            .unwrap();

        assert_ne!(runtime.child_pid(), original_pid);
        assert_eq!(app.active_checkout_root, fixture.target);
        assert!(app.runtime_info.session_id.is_none());
        assert!(app.input.current().is_empty());
        assert!(!app.worktree_open.input_locked());
        assert!(app.rpc_pending.has_slot(PendingRpcSlot::ModelList));
        assert!(app
            .log
            .iter()
            .any(|line| line.plain_text().contains("previous session remains in")));
        assert_eq!(
            app.overlays
                .runtime_dialogs
                .prompt
                .as_ref()
                .unwrap()
                .state
                .title,
            "Candidate prompt"
        );
        assert!(state.needs_redraw);
        assert_eq!(state.exit, ExitAction::None);
        assert!(state.pending_mouse_capture.is_none());
        assert!(state.update_choice_size.is_none());
        assert_eq!(
            state.last_memory_sample_at,
            io.now - DEBUG_PERF_MEMORY_SAMPLE_INTERVAL
        );
        assert!(!state.was_debug_perf_enabled);

        if mode.uses_inline_scrollback() {
            assert_eq!(app.log[0].plain_text(), "old transcript");
            assert_eq!(app.render_state.committed.line, 1);
            assert!(terminal.get_frame().area().height > 1);
        } else {
            assert!(!app
                .log
                .iter()
                .any(|line| line.plain_text() == "old transcript"));
            assert_eq!(app.render_state.committed.line, 0);
            assert_eq!(terminal.get_frame().area().height, 24);
            assert_eq!(app.image_preview.policy.kitty_id, Some(41));
        }

        let input = TerminalInput {
            event: key(KeyCode::Esc),
            now: io.now,
            startup_pending: false,
            owned_selection_enabled: mode.uses_alternate_screen(),
            frame_dirty: false,
            update_choice_size_matches: true,
        };
        assert!(!state.dispatch(
            &mut terminal,
            &mut app,
            runtime.active_parts().1,
            &mut io,
            Msg::Terminal(input),
        ));
        assert!(app.overlays.runtime_dialogs.prompt.is_none());

        let image_path = fixture.target.join("only-in-new-checkout.png");
        image::RgbaImage::new(4, 4).save(&image_path).unwrap();
        handle_command(&mut app, "only-in-new-checkout.png");
        settle(&mut app.image_preview);
        assert!(app.image_preview.error.is_none());
        assert_eq!(app.image_preview.label, image_path.to_string_lossy());

        let candidate_pid = runtime.child_pid();
        runtime.shutdown().unwrap();
        assert!(fixture
            .target
            .join(format!("answered-{candidate_pid}"))
            .is_file());
        assert!(!fixture
            .target
            .join(format!("answered-{original_pid}"))
            .exists());
    }
}

#[test]
fn run_loop_escape_cancels_preflight_and_keeps_the_original_runtime() {
    let fixture = Fixture::new();
    let mut runtime = fixture.host("ok");
    let original_pid = runtime.child_pid();
    let mut app = AppState {
        terminal_uses_alternate_screen: true,
        worktree_open: request(&fixture),
        ..AppState::default()
    };
    app.input.insert_str("original draft");
    let mut io = TestIo::new([key(KeyCode::Esc), ctrl_c()]);
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Alternate,
        &mut LoopRuntime::Host(&mut runtime, None),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert!(io.events.is_empty());
    assert!(runtime.preflight_id().is_none());
    assert_eq!(runtime.child_pid(), original_pid);
    assert!(!app.worktree_open.input_locked());
    assert_eq!(app.input.current(), "original draft");
    assert!(app
        .log
        .iter()
        .any(|line| line.plain_text() == "Opening checkout cancelled."));
    runtime.shutdown().unwrap();
}

#[test]
fn local_runtime_write_error_exits_run_loop_even_while_child_is_alive() {
    let args = [
        "-c".to_owned(),
        "exec 0<&-; echo '[runtime] ready'; exec sleep 5".to_owned(),
    ];
    let config = crate::app::runtime::RuntimeLaunchConfig {
        command: "sh",
        args: &args,
    };
    let launch =
        crate::app::runtime::launch::RuntimeLaunch::capture(Some(&config), None, None).unwrap();
    let mut runtime =
        crate::app::runtime::host::RuntimeHost::start(launch, std::sync::Arc::new(|| {})).unwrap();
    assert_eq!(
        runtime
            .active_parts()
            .0
            .recv_timeout(Duration::from_secs(2))
            .unwrap(),
        "[runtime] ready"
    );
    let _ = runtime
        .active_parts()
        .1
        .send_line("{\"jsonrpc\":\"2.0\",\"id\":\"1\",\"method\":\"initialize\"}\n");
    let deadline = Instant::now() + Duration::from_secs(2);
    while runtime.write_error().is_none() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(runtime.write_error().is_some());

    let mut app = AppState {
        terminal_uses_alternate_screen: true,
        ..AppState::default()
    };
    let mut io = TestIo::new([]);
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    run_loop(
        &mut app,
        &mut terminal,
        ResolvedTerminalMode::Alternate,
        &mut LoopRuntime::Host(&mut runtime, None),
        &mut None,
        &mut io,
    )
    .unwrap();

    assert!(
        app.log
            .iter()
            .any(|line| line.plain_text().contains("Runtime write failed")),
        "expected local write failure notice in log: {:?}",
        app.log
            .iter()
            .map(|line| line.plain_text())
            .collect::<Vec<_>>()
    );
    runtime.shutdown().unwrap();
}
