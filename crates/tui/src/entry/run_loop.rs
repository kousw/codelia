use crate::app::effect::Effect;
use crate::app::frame::{draw_frame, inline_viewport_height, DrawOutcome};
use crate::app::handlers::confirm::activate_pending_confirm_dialog;
use crate::app::runtime::{
    host::{RuntimeHost, RuntimePromotion},
    RuntimeMsg, RuntimeTx,
};
use crate::app::self_update;
use crate::app::util::{sample_memory, write_clipboard_text, PerfMemorySample};
use crate::app::{AppState, LocalPanel};
use crate::entry::input_thread::{is_terminal_disconnect_io_error, InputEvent, InputThread};
use crate::entry::remote_connection::RemoteStartup;
use crate::entry::terminal::{
    purge_crossterm_scrollback, rebuild_inline_terminal_for_resize, resize_inline_viewport,
    set_mouse_capture, with_synchronized_update, TerminalBackend, TerminalRestoreGuard,
    TuiTerminal,
};
use crate::entry::terminal_mode::ResolvedTerminalMode;
use crate::entry::worktree_switch;
use crate::event_loop::runtime::{drain_runtime_messages, RuntimeReceiver};
use crate::event_loop::update::{update, ExitAction, LocalMsg, Msg, TerminalInput, UpdateResult};
use crossterm::event::{Event, KeyCode, KeyEventKind};
use ratatui::{backend::Backend, layout::Position, Terminal};
use std::collections::VecDeque;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

const DEBUG_PERF_MEMORY_SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const EVENT_POLL_TIMEOUT: Duration = Duration::from_millis(50);
const INLINE_RESIZE_DEBOUNCE: Duration = Duration::from_millis(80);

#[cfg(unix)]
static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn request_shutdown(_: libc::c_int) {
    SHUTDOWN_REQUESTED.store(true, Ordering::Relaxed);
}

pub(crate) fn install_shutdown_signal_handlers() -> io::Result<()> {
    #[cfg(unix)]
    // The handler only stores to a lock-free atomic. Terminal and child I/O stay on the main thread.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = request_shutdown as *const () as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        for signal in [libc::SIGTERM, libc::SIGHUP] {
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

fn shutdown_requested() -> bool {
    #[cfg(unix)]
    return SHUTDOWN_REQUESTED.load(Ordering::Relaxed);
    #[cfg(not(unix))]
    false
}

enum WakeEvent {
    Terminal(io::Result<Event>),
    TerminalDisconnected,
    Runtime,
    ClipboardWritten(Result<usize, String>),
}

/// Unified wakeup channel bridging runtime reader threads, async clipboard
/// writes, and the terminal input thread so `run_loop` wakes in <1ms on any
/// arrival instead of stalling up to `EVENT_POLL_TIMEOUT`.
pub(crate) struct WakeHub {
    tx: mpsc::Sender<WakeEvent>,
    rx: mpsc::Receiver<WakeEvent>,
    runtime_pending: Arc<AtomicBool>,
}

impl WakeHub {
    pub(crate) fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            tx,
            rx,
            runtime_pending: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn runtime_notifier(&self) -> Arc<dyn Fn() + Send + Sync> {
        let tx = self.tx.clone();
        let pending = Arc::clone(&self.runtime_pending);
        Arc::new(move || {
            if !pending.swap(true, Ordering::AcqRel) {
                let _ = tx.send(WakeEvent::Runtime);
            }
        })
    }
}

pub(crate) struct RunLoopTerminal<'a> {
    terminal: &'a mut TuiTerminal,
    mode: ResolvedTerminalMode,
}

impl<'a> RunLoopTerminal<'a> {
    pub(crate) fn new(terminal: &'a mut TuiTerminal, mode: ResolvedTerminalMode) -> Self {
        Self { terminal, mode }
    }
}

pub(crate) fn run_tui_loop(
    app: &mut AppState,
    terminal_session: RunLoopTerminal<'_>,
    runtime: &mut RuntimeHost,
    remote: Option<RemoteStartup>,
    pending_initial_message: &mut Option<String>,
    wake_hub: WakeHub,
    restore_guard: &mut TerminalRestoreGuard,
) -> Result<(), Box<dyn std::error::Error>> {
    let initial_cursor = terminal_session.terminal.get_frame().area().as_position();
    terminal_session
        .terminal
        .backend_mut()
        .enable_cursor_tracking(initial_cursor);
    let mut io = ProductionIo::new(restore_guard, wake_hub)?;
    run_loop(
        app,
        terminal_session.terminal,
        terminal_session.mode,
        &mut LoopRuntime::Host(runtime, remote),
        pending_initial_message,
        &mut io,
    )
}

enum LoopRuntime<'a> {
    Host(&'a mut RuntimeHost, Option<RemoteStartup>),
    #[cfg(test)]
    Test(&'a RuntimeReceiver, &'a mut dyn RuntimeTx),
}

impl LoopRuntime<'_> {
    fn active_parts(&mut self) -> (&RuntimeReceiver, &mut dyn RuntimeTx) {
        match self {
            Self::Host(host, _) => host.active_parts(),
            #[cfg(test)]
            Self::Test(rx, tx) => (rx, *tx),
        }
    }

    fn drain_parts(
        &mut self,
    ) -> (
        &RuntimeReceiver,
        &mut dyn RuntimeTx,
        Option<&mut RemoteStartup>,
    ) {
        match self {
            Self::Host(host, remote) => {
                let (rx, tx) = host.active_parts();
                (rx, tx, remote.as_mut())
            }
            #[cfg(test)]
            Self::Test(rx, tx) => (rx, *tx, None),
        }
    }

    fn host(&mut self) -> Option<&mut RuntimeHost> {
        match self {
            Self::Host(host, _) => Some(host),
            #[cfg(test)]
            Self::Test(..) => None,
        }
    }
}

trait LoopIo<B: Backend> {
    fn before_runtime_drain(&mut self) {}
    fn terminal_disconnected(&self) -> bool {
        false
    }
    fn terminal_output_disconnected(&self) -> bool {
        self.terminal_disconnected()
    }
    fn poll_event(
        &mut self,
        terminal: &mut Terminal<B>,
        timeout: Duration,
    ) -> io::Result<Option<Event>>;
    fn poll_local_completions(&mut self) -> Vec<LocalMsg> {
        Vec::new()
    }
    #[cfg(test)]
    fn child_exit(&mut self) -> Option<String> {
        None
    }
    fn now(&self) -> Instant;
    fn memory_sample(&mut self, runtime_pid: Option<u32>) -> PerfMemorySample {
        sample_memory(runtime_pid)
    }
    fn refresh_for_worktree(
        &mut self,
        _: &mut Terminal<B>,
        _: &AppState,
        _: &mut AppState,
    ) -> Result<(), B::Error> {
        Ok(())
    }
    fn execute(
        &mut self,
        terminal: &mut Terminal<B>,
        app: &mut AppState,
        effect: Effect,
    ) -> Option<LocalMsg>;
    fn synchronized_draw(
        &mut self,
        terminal: &mut Terminal<B>,
        draw: impl FnOnce(&mut Terminal<B>) -> Result<DrawOutcome, B::Error>,
    ) -> Result<DrawOutcome, B::Error>;
    fn synchronized_inline_rebuild_and_draw(
        &mut self,
        terminal: &mut Terminal<B>,
        app: &mut AppState,
        inline_height: u16,
    ) -> Result<DrawOutcome, B::Error>;
}

enum PendingTerminal {
    Event(io::Result<Event>),
    Disconnected,
}

#[derive(Default)]
struct TerminalWakeQueue {
    pending: VecDeque<PendingTerminal>,
    peer_disconnected: bool,
    disconnected: bool,
}

impl TerminalWakeQueue {
    fn push_event(&mut self, event: io::Result<Event>) {
        self.pending.push_back(PendingTerminal::Event(event));
    }

    fn push_disconnected(&mut self) {
        self.peer_disconnected = true;
        self.pending.push_back(PendingTerminal::Disconnected);
    }

    fn mark_peer_disconnected(&mut self) {
        self.peer_disconnected = true;
    }

    fn is_peer_disconnected(&self) -> bool {
        self.peer_disconnected || self.disconnected
    }

    fn is_disconnected(&self) -> bool {
        self.disconnected
    }

    /// Promote a disconnect sentinel only once every earlier terminal event has
    /// been popped so EOF/hangup never overtakes buffered input.
    fn advance_disconnect_if_front(&mut self) {
        if matches!(self.pending.front(), Some(PendingTerminal::Disconnected)) {
            self.pending.pop_front();
            self.disconnected = true;
        }
    }

    fn pop_next(&mut self) -> Option<io::Result<Option<Event>>> {
        match self.pending.pop_front()? {
            PendingTerminal::Event(result) => Some(result.map(Some)),
            PendingTerminal::Disconnected => {
                self.disconnected = true;
                Some(Ok(None))
            }
        }
    }
}

struct ProductionIo<'a> {
    restore_guard: &'a mut TerminalRestoreGuard,
    wake_tx: mpsc::Sender<WakeEvent>,
    wake_rx: mpsc::Receiver<WakeEvent>,
    runtime_pending: Arc<AtomicBool>,
    has_unread_runtime_wake: bool,
    terminal_queue: TerminalWakeQueue,
    pending_local: VecDeque<LocalMsg>,
    _input_thread: InputThread,
    clipboard_tx: Option<mpsc::Sender<String>>,
}

impl<'a> ProductionIo<'a> {
    fn new(restore_guard: &'a mut TerminalRestoreGuard, wake_hub: WakeHub) -> io::Result<Self> {
        let input_tx = wake_hub.tx.clone();
        let input_thread = InputThread::spawn(move |event| {
            let wake_event = match event {
                InputEvent::Event(result) => WakeEvent::Terminal(result),
                InputEvent::Disconnected => WakeEvent::TerminalDisconnected,
            };
            input_tx.send(wake_event).is_ok()
        })?;
        Ok(Self {
            restore_guard,
            wake_tx: wake_hub.tx,
            wake_rx: wake_hub.rx,
            runtime_pending: wake_hub.runtime_pending,
            has_unread_runtime_wake: false,
            terminal_queue: TerminalWakeQueue::default(),
            pending_local: VecDeque::new(),
            _input_thread: input_thread,
            clipboard_tx: None,
        })
    }

    fn drain_ready_wakes(&mut self) {
        while let Ok(item) = self.wake_rx.try_recv() {
            match item {
                WakeEvent::Terminal(ev) => self.terminal_queue.push_event(ev),
                WakeEvent::TerminalDisconnected => self.terminal_queue.push_disconnected(),
                WakeEvent::Runtime => {
                    // Preserve the wake until the next runtime drain; clearing
                    // `runtime_pending` here would drop wakes that arrived after
                    // `drain_runtime_messages` finished.
                    self.has_unread_runtime_wake = true;
                }
                WakeEvent::ClipboardWritten(result) => {
                    self.pending_local.push_back(LocalMsg::ClipboardWritten {
                        result,
                        now: Instant::now(),
                    });
                }
            }
        }
        self.terminal_queue.advance_disconnect_if_front();
    }

    fn ensure_clipboard_worker(&mut self) -> io::Result<&mpsc::Sender<String>> {
        if self.clipboard_tx.is_none() {
            let (tx, rx) = mpsc::channel::<String>();
            let wake_tx = self.wake_tx.clone();
            spawn_clipboard_worker(rx, wake_tx, |text| {
                write_clipboard_text(text)
                    .map(|_| text.chars().count())
                    .map_err(|error| error.to_string())
            })?;
            self.clipboard_tx = Some(tx);
        }
        Ok(self.clipboard_tx.as_ref().expect("clipboard worker sender"))
    }
}

fn spawn_clipboard_worker<F>(
    rx: mpsc::Receiver<String>,
    wake_tx: mpsc::Sender<WakeEvent>,
    mut writer: F,
) -> io::Result<thread::JoinHandle<()>>
where
    F: FnMut(&str) -> Result<usize, String> + Send + 'static,
{
    thread::Builder::new()
        .name("codelia-clipboard-write".to_string())
        .spawn(move || {
            while let Ok(text) = rx.recv() {
                let result = writer(&text);
                if wake_tx.send(WakeEvent::ClipboardWritten(result)).is_err() {
                    break;
                }
            }
        })
}

impl Drop for ProductionIo<'_> {
    fn drop(&mut self) {
        self.clipboard_tx.take();
    }
}

impl LoopIo<TerminalBackend> for ProductionIo<'_> {
    fn before_runtime_drain(&mut self) {
        self.runtime_pending.store(false, Ordering::Release);
        self.has_unread_runtime_wake = false;
    }

    fn terminal_disconnected(&self) -> bool {
        self.terminal_queue.is_disconnected()
    }

    fn terminal_output_disconnected(&self) -> bool {
        self.terminal_queue.is_peer_disconnected()
    }

    fn poll_event(&mut self, _: &mut TuiTerminal, timeout: Duration) -> io::Result<Option<Event>> {
        if self.terminal_queue.is_disconnected() {
            return Ok(None);
        }
        if let Some(result) = self.terminal_queue.pop_next() {
            return result;
        }
        if self.has_unread_runtime_wake
            || self.runtime_pending.load(Ordering::Acquire)
            || !self.pending_local.is_empty()
        {
            self.has_unread_runtime_wake = false;
            return Ok(None);
        }
        if timeout.is_zero() {
            self.drain_ready_wakes();
            if self.terminal_queue.is_disconnected() {
                return Ok(None);
            }
            return self.terminal_queue.pop_next().unwrap_or(Ok(None));
        }
        match self.wake_rx.recv_timeout(timeout) {
            Ok(WakeEvent::Terminal(event)) => event.map(Some),
            Ok(WakeEvent::TerminalDisconnected) => {
                self.terminal_queue.push_disconnected();
                self.terminal_queue.advance_disconnect_if_front();
                Ok(None)
            }
            Ok(WakeEvent::Runtime) => Ok(None),
            Ok(WakeEvent::ClipboardWritten(result)) => {
                self.pending_local.push_back(LocalMsg::ClipboardWritten {
                    result,
                    now: self.now(),
                });
                Ok(None)
            }
            Err(mpsc::RecvTimeoutError::Timeout) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                Ok(None)
            }
        }
    }

    fn poll_local_completions(&mut self) -> Vec<LocalMsg> {
        self.drain_ready_wakes();
        self.pending_local.drain(..).collect()
    }

    fn refresh_for_worktree(
        &mut self,
        terminal: &mut TuiTerminal,
        previous: &AppState,
        next: &mut AppState,
    ) -> io::Result<()> {
        self.restore_guard.replace_preview_image(
            terminal.backend_mut(),
            previous.image_preview.policy.kitty_id,
            next.image_preview.policy.kitty_id,
        )?;
        if !next.terminal_uses_alternate_screen {
            let size = terminal.size()?;
            resize_inline_viewport(
                terminal,
                inline_viewport_height(next, size.width, size.height),
                |_, origin| TerminalBackend::with_tracked_cursor(io::stdout(), origin),
            )?;
        }
        Ok(())
    }

    fn now(&self) -> Instant {
        Instant::now()
    }

    fn execute(
        &mut self,
        terminal: &mut TuiTerminal,
        app: &mut AppState,
        effect: Effect,
    ) -> Option<LocalMsg> {
        match effect {
            Effect::SetMouseCapture(enabled) => set_mouse_capture(terminal, enabled),
            Effect::WriteClipboard { text } => {
                let send_result = self
                    .ensure_clipboard_worker()
                    .map_err(|error| format!("clipboard worker failed: {error}"))
                    .and_then(|tx| {
                        tx.send(text)
                            .map_err(|_| "clipboard worker channel closed".to_string())
                    });
                if let Err(error) = send_result {
                    self.clipboard_tx = None;
                    return Some(LocalMsg::ClipboardWritten {
                        result: Err(error),
                        now: self.now(),
                    });
                }
            }
            Effect::StartClipboardImport => {
                return Some(LocalMsg::ClipboardImportStarted(
                    app.start_clipboard_import(),
                ));
            }
            Effect::StartUpdateControl(action) => self_update::start(app, action),
        }
        None
    }

    fn synchronized_draw(
        &mut self,
        terminal: &mut TuiTerminal,
        draw: impl FnOnce(&mut TuiTerminal) -> Result<DrawOutcome, io::Error>,
    ) -> Result<DrawOutcome, io::Error> {
        match with_synchronized_update(terminal, draw) {
            Ok(outcome) => Ok(outcome),
            Err(error) if is_terminal_disconnect_io_error(&error) => {
                self.terminal_queue.mark_peer_disconnected();
                Ok(DrawOutcome::default())
            }
            Err(error) => Err(error),
        }
    }

    fn synchronized_inline_rebuild_and_draw(
        &mut self,
        terminal: &mut TuiTerminal,
        app: &mut AppState,
        inline_height: u16,
    ) -> Result<DrawOutcome, io::Error> {
        let result = with_synchronized_update(terminal, |terminal| {
            rebuild_inline_terminal_for_resize(
                terminal,
                inline_height,
                purge_crossterm_scrollback,
                |_| TerminalBackend::with_tracked_cursor(io::stdout(), Position::ORIGIN),
            )?;
            app.reset_inline_scrollback_for_replay();
            draw_frame(terminal, app, true)
        });
        match result {
            Ok(outcome) => Ok(outcome),
            Err(error) if is_terminal_disconnect_io_error(&error) => {
                self.terminal_queue.mark_peer_disconnected();
                Ok(DrawOutcome::default())
            }
            Err(error) => Err(error),
        }
    }
}

struct LoopState {
    needs_redraw: bool,
    exit: ExitAction,
    pending_mouse_capture: Option<Effect>,
    update_choice_size: Option<ratatui::layout::Size>,
    inline_resize_debounce_until: Option<Instant>,
    inline_rebuild_pending: bool,
    last_inline_size: Option<ratatui::layout::Size>,
    last_memory_sample_at: Instant,
    was_debug_perf_enabled: bool,
}

impl LoopState {
    fn new(
        now: Instant,
        debug_perf_enabled: bool,
        initial_inline_size: Option<ratatui::layout::Size>,
    ) -> Self {
        Self {
            needs_redraw: true,
            exit: ExitAction::None,
            pending_mouse_capture: None,
            update_choice_size: None,
            inline_resize_debounce_until: None,
            inline_rebuild_pending: false,
            last_inline_size: initial_inline_size,
            last_memory_sample_at: now - DEBUG_PERF_MEMORY_SAMPLE_INTERVAL,
            was_debug_perf_enabled: debug_perf_enabled,
        }
    }

    fn promote<B: Backend, I: LoopIo<B>>(
        &mut self,
        terminal: &mut Terminal<B>,
        app: &mut AppState,
        mode: ResolvedTerminalMode,
        io: &mut I,
        host: &mut RuntimeHost,
        promotion: RuntimePromotion,
    ) -> Result<(), B::Error> {
        let prev_inline_size = self.last_inline_size;
        let prev_rebuild_pending = self.inline_rebuild_pending;
        let mut next = worktree_switch::build_promoted_app(app, host, &promotion);
        io.refresh_for_worktree(terminal, app, &mut next)?;
        if mode.uses_inline_scrollback() {
            next.retain_inline_transcript(app);
        }
        *app = next;
        let inline_size = mode
            .uses_inline_scrollback()
            .then(|| terminal.size().ok())
            .flatten();
        *self = Self::new(io.now(), app.debug_perf_enabled, inline_size);
        if mode.uses_inline_scrollback() {
            let width_mismatch =
                inline_size.is_some_and(|size| terminal.get_frame().area().width != size.width);
            if prev_rebuild_pending
                || (prev_inline_size.is_some() && inline_size != prev_inline_size)
                || width_mismatch
            {
                self.inline_rebuild_pending = true;
                self.last_inline_size = prev_inline_size;
            }
        }
        let (_, tx) = host.active_parts();
        for message in promotion.startup_messages {
            let _ = self.dispatch(terminal, app, tx, io, Msg::Runtime(message));
        }
        Ok(())
    }

    fn apply<B: Backend, I: LoopIo<B>>(
        &mut self,
        terminal: &mut Terminal<B>,
        app: &mut AppState,
        tx: &mut dyn RuntimeTx,
        io: &mut I,
        result: UpdateResult,
    ) -> bool {
        if result.exit == ExitAction::ExitNow {
            self.exit = ExitAction::ExitNow;
            return true;
        }
        if result.exit == ExitAction::DrawThenExit {
            self.exit = ExitAction::DrawThenExit;
        }
        self.needs_redraw |= result.needs_redraw;
        for effect in result.effects {
            if matches!(effect, Effect::SetMouseCapture(_)) {
                // Keep terminal mode writes next to the draw they affect.
                self.pending_mouse_capture = Some(effect);
            } else {
                self.execute_effect(terminal, app, tx, io, effect);
            }
        }
        false
    }

    fn execute_effect<B: Backend, I: LoopIo<B>>(
        &mut self,
        terminal: &mut Terminal<B>,
        app: &mut AppState,
        tx: &mut dyn RuntimeTx,
        io: &mut I,
        effect: Effect,
    ) {
        let started = io.now();
        let completion = io.execute(terminal, app, effect);
        app.perf.record_effect(io.now().duration_since(started));
        if let Some(completion) = completion {
            let nested = update(app, Msg::Local(completion), tx);
            debug_assert!(nested.effects.is_empty());
            if nested.exit != ExitAction::None {
                self.exit = nested.exit;
            }
            self.needs_redraw |= nested.needs_redraw;
        }
    }

    fn dispatch<B: Backend, I: LoopIo<B>>(
        &mut self,
        terminal: &mut Terminal<B>,
        app: &mut AppState,
        tx: &mut dyn RuntimeTx,
        io: &mut I,
        msg: Msg<'_>,
    ) -> bool {
        let result = update(app, msg, tx);
        self.apply(terminal, app, tx, io, result)
    }
}

fn run_loop<B: Backend, I: LoopIo<B>>(
    app: &mut AppState,
    terminal: &mut Terminal<B>,
    mode: ResolvedTerminalMode,
    runtime: &mut LoopRuntime<'_>,
    pending_initial_message: &mut Option<String>,
    io: &mut I,
) -> Result<(), Box<dyn std::error::Error>>
where
    B::Error: 'static,
{
    app.last_ctrl_c_at = None;
    let initial_inline_size = mode
        .uses_inline_scrollback()
        .then(|| terminal.size().ok())
        .flatten();
    let mut state = LoopState::new(io.now(), app.debug_perf_enabled, initial_inline_size);
    let mut preflight = None;

    while !shutdown_requested() && !io.terminal_disconnected() {
        let active_started = io.now();
        let mut active_work = false;
        io.before_runtime_drain();
        let preflight_id = runtime
            .host()
            .and_then(|host| host.preflight_id().map(str::to_owned));
        let remote_closed = runtime.host().is_some_and(|host| host.remote_closed());
        let (rx, tx, mut remote) = runtime.drain_parts();
        let drain = drain_runtime_messages(app, rx, tx, |app, msg, tx| {
            let msg = match msg {
                RuntimeMsg::RpcResponse(response)
                    if preflight_id.as_deref() == Some(response.id.as_str()) =>
                {
                    preflight = Some(response);
                    return false;
                }
                msg => msg,
            };
            if let Some(remote) = remote
                .as_deref_mut()
                .filter(|remote| remote.owns_startup_messages())
            {
                return remote.handle_message(app, msg, tx, active_started);
            }
            let result = update(app, Msg::Runtime(msg), tx);
            let redraw = result.needs_redraw;
            let _ = state.apply(terminal, app, tx, io, result);
            redraw
        });
        state.needs_redraw |= drain.needs_redraw;
        active_work |= drain.needs_redraw;

        if shutdown_requested() {
            break;
        }
        let mut child_exit = match runtime.host() {
            Some(host) => host.child_exit(),
            #[cfg(test)]
            None => io.child_exit(),
            #[cfg(not(test))]
            None => None,
        };
        let mut remote_ended = false;
        if let LoopRuntime::Host(host, Some(remote)) = runtime {
            host.poll_reapers();
            let exit = child_exit.take();
            let write_error = host.write_error();
            let writer_failed = write_error.is_some();
            let ended = write_error
                .or(exit)
                .or_else(|| remote_closed.then(|| "EOF".to_owned()));
            remote_ended = ended.is_some();
            let ended = ended
                .filter(|_| !drain.hit_cap || writer_failed)
                .map(|reason| {
                    (
                        reason,
                        drain.readers_closed
                            || ((remote_closed || writer_failed) && app.runtime_ready()),
                    )
                });
            if remote.poll(app, host, ended, io.now()) {
                preflight = None;
                state.needs_redraw = true;
            }
        } else if let LoopRuntime::Host(host, None) = runtime {
            child_exit = child_exit.or_else(|| host.write_error());
        }
        if let Some(host) = runtime.host().filter(|_| {
            child_exit.is_none() && !remote_ended && !drain.hit_cap && app.runtime_ready()
        }) {
            let was_opening = app.worktree_open.input_locked();
            let log_version = app.log_version;
            if let Some(promotion) = worktree_switch::poll(
                app,
                host,
                preflight.take(),
                pending_initial_message.is_some(),
            ) {
                state.promote(terminal, app, mode, io, host, promotion)?;
            }
            state.needs_redraw |=
                was_opening != app.worktree_open.input_locked() || log_version != app.log_version;
        }
        let runtime_pid = if app.remote.is_some() {
            None
        } else {
            runtime.host().and_then(|host| host.active_pid())
        };
        let (_, tx) = runtime.active_parts();
        let _ = state.dispatch(
            terminal,
            app,
            tx,
            io,
            Msg::Local(LocalMsg::PollImagePreview),
        );
        if let Some(completion) = self_update::poll(app) {
            let _ = state.dispatch(
                terminal,
                app,
                tx,
                io,
                Msg::Local(LocalMsg::UpdateControl(completion)),
            );
        }
        let _ = state.dispatch(
            terminal,
            app,
            tx,
            io,
            Msg::Local(LocalMsg::PollStartupConfirmations),
        );
        for (marker, result) in app.clipboard_import.poll() {
            let _ = state.dispatch(
                terminal,
                app,
                tx,
                io,
                Msg::Local(LocalMsg::ClipboardImported { marker, result }),
            );
        }
        for local_msg in io.poll_local_completions() {
            active_work = true;
            let _ = state.dispatch(terminal, app, tx, io, Msg::Local(local_msg));
        }
        if shutdown_requested() || io.terminal_disconnected() {
            break;
        }

        let startup_pending = app.startup_confirmations.is_pending();
        let _ = state.dispatch(
            terminal,
            app,
            tx,
            io,
            Msg::PreDrawTick {
                startup_pending,
                pending_initial_message,
            },
        );
        if state.exit == ExitAction::ExitNow {
            break;
        }
        if state.exit == ExitAction::None {
            if let Some(status) = child_exit {
                let _ = state.dispatch(
                    terminal,
                    app,
                    tx,
                    io,
                    Msg::Local(LocalMsg::RuntimeExited(status)),
                );
            }
        }

        if let Some(effect) = state.pending_mouse_capture.take() {
            state.execute_effect(terminal, app, tx, io, effect);
        }

        let debouncing_inline_resize = mode.uses_inline_scrollback()
            && state.exit != ExitAction::DrawThenExit
            && state
                .inline_resize_debounce_until
                .is_some_and(|deadline| io.now() < deadline);

        if state.needs_redraw && !debouncing_inline_resize && !io.terminal_output_disconnected() {
            active_work = true;
            let frame_started = io.now();
            let size_before = if !app.overlays.runtime_dialogs.is_any_open()
                && matches!(app.overlays.local_panel, Some(LocalPanel::UpdatePicker(_)))
            {
                terminal.size().ok()
            } else {
                None
            };
            let mut mid_draw_inline_resize = false;
            let outcome = if mode.uses_inline_scrollback() {
                let current_size = terminal.size().ok();
                let needs_inline_rebuild = state.inline_rebuild_pending
                    || (state.last_inline_size.is_some()
                        && current_size.is_some()
                        && current_size != state.last_inline_size);
                state.inline_resize_debounce_until = None;
                state.inline_rebuild_pending = false;
                let outcome = if needs_inline_rebuild {
                    let inline_height = current_size.map_or(12, |size| {
                        inline_viewport_height(app, size.width, size.height)
                    });
                    io.synchronized_inline_rebuild_and_draw(terminal, app, inline_height)?
                } else {
                    io.synchronized_draw(terminal, |terminal| draw_frame(terminal, app, true))?
                };
                let size_after = terminal.size().ok();
                if current_size.is_some() && size_after.is_some() && size_after != current_size {
                    // The terminal resized mid-draw (e.g. during draw_frame's restoring draw).
                    // Schedule a clean rebuild rather than recording the new size as clean.
                    mid_draw_inline_resize = true;
                    state.inline_rebuild_pending = true;
                    state.inline_resize_debounce_until = Some(io.now() + INLINE_RESIZE_DEBOUNCE);
                    state.last_inline_size = current_size;
                } else {
                    state.last_inline_size = size_after.or(current_size);
                }
                outcome
            } else {
                io.synchronized_draw(terminal, |terminal| draw_frame(terminal, app, false))?
            };
            state.update_choice_size = size_before.filter(|size| {
                app.render_state.drawn_update_choice.is_some()
                    && terminal.size().ok() == Some(*size)
            });
            app.record_perf_frame(io.now().duration_since(frame_started), outcome.draw_elapsed);
            if activate_pending_confirm_dialog(app) {
                state.needs_redraw = true;
                app.perf
                    .record_tick(io.now().duration_since(active_started));
                continue;
            }
            state.needs_redraw = outcome.request_redraw || mid_draw_inline_resize;
            app.assert_render_invariants();
        }
        if active_work {
            app.perf
                .record_tick(io.now().duration_since(active_started));
        }
        if state.exit == ExitAction::DrawThenExit {
            break;
        }

        let mut post_poll_work = false;
        let mut post_poll_started = io.now();
        let poll_timeout = if drain.hit_cap {
            Duration::ZERO
        } else if let Some(deadline) = state.inline_resize_debounce_until {
            deadline
                .saturating_duration_since(io.now())
                .min(EVENT_POLL_TIMEOUT)
        } else {
            EVENT_POLL_TIMEOUT
        };
        if let Some(event) = io.poll_event(terminal, poll_timeout)? {
            if shutdown_requested() || io.terminal_disconnected() {
                break;
            }
            post_poll_started = io.now();
            post_poll_work = true;
            if let Some(line) = format_debug_key_event(app, &event) {
                if !crate::app::util::debug::append_debug_file_line("tui-keys.log", &line) {
                    app.push_line(crate::app::state::LogKind::Status, line);
                    state.needs_redraw = true;
                }
            }
            let is_resize = matches!(&event, Event::Resize(_, _));
            let update_choice_size_matches = !matches!(
                &event, Event::Key(key) if key.kind == KeyEventKind::Press && key.code == KeyCode::Enter
            ) || app.image_preview.is_open()
                || app.render_state.drawn_update_choice.is_none()
                || (state.update_choice_size.is_some()
                    && terminal.size().ok() == state.update_choice_size);
            let input = TerminalInput {
                event,
                now: io.now(),
                startup_pending,
                owned_selection_enabled: mode == ResolvedTerminalMode::Alternate,
                frame_dirty: state.needs_redraw,
                update_choice_size_matches,
            };
            let was_opening = app.worktree_open.input_locked();
            let result = update(app, Msg::Terminal(input), tx);
            let skip_post_input_tick = result.skip_post_input_tick;
            if state.apply(terminal, app, tx, io, result) {
                break;
            }
            if mode.uses_inline_scrollback() {
                if is_resize {
                    state.inline_rebuild_pending = true;
                    state.inline_resize_debounce_until = Some(io.now() + INLINE_RESIZE_DEBOUNCE);
                } else if state.inline_resize_debounce_until.is_some() {
                    // Flush pending resize immediately on non-resize user input.
                    state.inline_resize_debounce_until = Some(io.now());
                }
            }
            if skip_post_input_tick {
                if was_opening && !app.worktree_open.input_locked() {
                    if let Some(host) = runtime.host() {
                        host.cancel_switch();
                    }
                    preflight = None;
                }
                app.perf
                    .record_tick(io.now().duration_since(post_poll_started));
                continue;
            }
        }

        if shutdown_requested() || io.terminal_disconnected() {
            break;
        }

        let now = io.now();
        let _ = state.dispatch(
            terminal,
            app,
            tx,
            io,
            Msg::PostInputTick {
                now,
                startup_pending,
            },
        );
        if app.debug_perf_enabled && !state.was_debug_perf_enabled {
            state.last_memory_sample_at = now - DEBUG_PERF_MEMORY_SAMPLE_INTERVAL;
        }
        state.was_debug_perf_enabled = app.debug_perf_enabled;
        if app.debug_perf_enabled
            && now.duration_since(state.last_memory_sample_at) >= DEBUG_PERF_MEMORY_SAMPLE_INTERVAL
        {
            state.last_memory_sample_at = now;
            let sample = io.memory_sample(runtime_pid);
            let _ = state.dispatch(
                terminal,
                app,
                tx,
                io,
                Msg::Local(LocalMsg::MemorySample(sample)),
            );
        }
        if post_poll_work {
            app.perf
                .record_tick(io.now().duration_since(post_poll_started));
        }
    }

    Ok(())
}

fn format_debug_key_event(app: &AppState, event: &Event) -> Option<String> {
    if !crate::app::util::debug::debug_config().keys {
        return None;
    }
    format_key_trace_line(app, event)
}

fn format_key_trace_line(app: &AppState, event: &Event) -> Option<String> {
    if app
        .overlays
        .runtime_dialogs
        .prompt
        .as_ref()
        .is_some_and(|prompt| prompt.state.secret)
    {
        return None;
    }
    let Event::Key(key) = event else {
        return None;
    };
    if key.kind != KeyEventKind::Press {
        return None;
    }
    Some(format!(
        "key: code={:?} mods={:?} kind={:?}",
        key.code, key.modifiers, key.kind
    ))
}

#[cfg(test)]
mod tests;
