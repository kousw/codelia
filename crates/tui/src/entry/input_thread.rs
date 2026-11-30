use crossterm::event::{self, Event};
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::Duration;

const INPUT_THREAD_POLL_SLICE: Duration = Duration::from_millis(25);
const INPUT_THREAD_JOIN_TIMEOUT: Duration = Duration::from_millis(200);
// `crossterm 0.29`'s `use-dev-tty` reader loops `while !timeout.leftover().is_zero()`,
// so `Duration::ZERO` skips `poll(2)` completely and always returns `Ok(false)`.
// A short drain slice lets crossterm read buffered/ready bytes and SIGWINCH events
// while returning promptly on EOF (`read() == 0`), and is only entered after activity
// or a size change (never on idle timeouts).
#[cfg(unix)]
const CROSSTERM_DRAIN_TIMEOUT: Duration = Duration::from_millis(2);

pub(crate) enum InputEvent {
    Event(io::Result<Event>),
    Disconnected,
}

pub(crate) fn is_terminal_disconnect_io_error(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        unix::is_disconnect_error(error) || error.kind() == io::ErrorKind::BrokenPipe
    }
    #[cfg(not(unix))]
    {
        error.kind() == io::ErrorKind::BrokenPipe
    }
}

/// Owns the background terminal input thread and guards against TTY disconnect
/// hangs and shutdown deadlocks:
/// 1. Combined with `crossterm`'s `use-dev-tty` (`poll(2)`) reader, Unix sleeps
///    in `libc::poll`, drains any remaining readable bytes and parser-buffered
///    events first, and emits `InputEvent::Disconnected` once the TTY hangs up
///    with no bytes left to read.
/// 2. Dropping the thread waits with a bounded timeout so shutdown can never
///    deadlock in `JoinHandle::join` if the worker is blocked mid-sequence.
pub(crate) struct InputThread {
    stop: Arc<AtomicBool>,
    done_rx: mpsc::Receiver<()>,
    handle: Option<thread::JoinHandle<()>>,
    join_timeout: Duration,
}

impl InputThread {
    pub(crate) fn spawn(
        on_event: impl FnMut(InputEvent) -> bool + Send + 'static,
    ) -> io::Result<Self> {
        Self::spawn_with(INPUT_THREAD_JOIN_TIMEOUT, move |stop| {
            run_input_loop(&stop, on_event);
        })
    }

    fn spawn_with(
        join_timeout: Duration,
        runner: impl FnOnce(Arc<AtomicBool>) + Send + 'static,
    ) -> io::Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let (done_tx, done_rx) = mpsc::channel();
        let handle = thread::Builder::new()
            .name("codelia-tui-input".to_string())
            .spawn(move || {
                struct DoneGuard(mpsc::Sender<()>);
                impl Drop for DoneGuard {
                    fn drop(&mut self) {
                        // Receiver may already be dropped if shutdown timed out.
                        let _ = self.0.send(());
                    }
                }
                let _done = DoneGuard(done_tx);
                runner(stop_flag);
            })?;
        Ok(Self {
            stop,
            done_rx,
            handle: Some(handle),
            join_timeout,
        })
    }
}

impl Drop for InputThread {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let exited = matches!(
            self.done_rx.recv_timeout(self.join_timeout),
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected)
        );
        if exited {
            if let Some(handle) = self.handle.take() {
                // Best-effort join after completion signal; ignore worker panic on exit.
                let _ = handle.join();
            }
        }
        // If the worker did not exit within `join_timeout`, detach the handle so
        // shutdown completes instead of hanging forever; process exit reclaims it.
    }
}

fn run_input_loop(stop_flag: &AtomicBool, mut on_event: impl FnMut(InputEvent) -> bool) {
    #[cfg(unix)]
    if let Some(monitor) = unix::TtyMonitor::open() {
        let fd = monitor.as_raw_fd();
        let mut last_size = crossterm::terminal::size().ok();
        while !stop_flag.load(Ordering::Acquire) {
            match unix::poll_tty_fd(fd, INPUT_THREAD_POLL_SLICE) {
                Ok(unix::TtyPollStatus::Disconnected) => {
                    let _ = on_event(InputEvent::Disconnected);
                    return;
                }
                Ok(unix::TtyPollStatus::Timeout) => {
                    // Avoid entering crossterm's short poll loop while idle (on Linux,
                    // `filedescriptor` truncates sub-millisecond remainders to `poll(0)`).
                    // Check `TIOCGWINSZ` instead so SIGWINCH resizes are still noticed
                    // even when `SA_RESTART` suppresses `EINTR`.
                    let current_size = crossterm::terminal::size().ok();
                    if current_size == last_size {
                        continue;
                    }
                    last_size = current_size;
                }
                Ok(unix::TtyPollStatus::Ready | unix::TtyPollStatus::Interrupted) => {}
                Err(error) => {
                    let _ = on_event(InputEvent::Event(Err(error)));
                    return;
                }
            }
            if stop_flag.load(Ordering::Acquire) {
                return;
            }
            // Drain all ready events (including parser-buffered events, >1 KiB
            // input bursts, and SIGWINCH resize events) before re-checking
            // disconnect state so a peer hangup never overtakes queued input.
            while !stop_flag.load(Ordering::Acquire) {
                match event::poll(CROSSTERM_DRAIN_TIMEOUT) {
                    Ok(true) => match event::read() {
                        Ok(ev) => {
                            if let Event::Resize(cols, rows) = ev {
                                last_size = Some((cols, rows));
                            }
                            if !on_event(InputEvent::Event(Ok(ev))) {
                                return;
                            }
                        }
                        Err(error) => {
                            let event = if unix::is_tty_disconnect_after_error(fd, &error) {
                                InputEvent::Disconnected
                            } else {
                                InputEvent::Event(Err(error))
                            };
                            let _ = on_event(event);
                            return;
                        }
                    },
                    Ok(false) => break,
                    Err(error) => {
                        let event = if unix::is_tty_disconnect_after_error(fd, &error) {
                            InputEvent::Disconnected
                        } else {
                            InputEvent::Event(Err(error))
                        };
                        let _ = on_event(event);
                        return;
                    }
                }
            }
        }
        return;
    }

    while !stop_flag.load(Ordering::Acquire) {
        match event::poll(INPUT_THREAD_POLL_SLICE) {
            Ok(true) => {
                if !on_event(InputEvent::Event(event::read())) {
                    break;
                }
            }
            Ok(false) => {}
            Err(error) => {
                let _ = on_event(InputEvent::Event(Err(error)));
                break;
            }
        }
    }
}

#[cfg(unix)]
mod unix {
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::unix::io::{AsRawFd, RawFd};
    use std::time::Duration;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) enum TtyPollStatus {
        Ready,
        Timeout,
        Interrupted,
        Disconnected,
    }

    pub(super) enum TtyMonitor {
        Stdin,
        DevTty(File),
    }

    impl TtyMonitor {
        /// Match crossterm's `tty_fd()` selection: stdin when it is a TTY,
        /// otherwise `/dev/tty`.
        pub(super) fn open() -> Option<Self> {
            // SAFETY: `isatty` is thread-safe and only queries fd 0 metadata.
            if unsafe { libc::isatty(libc::STDIN_FILENO) == 1 } {
                return Some(Self::Stdin);
            }
            OpenOptions::new()
                .read(true)
                .open("/dev/tty")
                .ok()
                .map(Self::DevTty)
        }

        pub(super) fn as_raw_fd(&self) -> RawFd {
            match self {
                Self::Stdin => libc::STDIN_FILENO,
                Self::DevTty(file) => file.as_raw_fd(),
            }
        }
    }

    pub(super) fn poll_tty_fd(fd: RawFd, timeout: Duration) -> io::Result<TtyPollStatus> {
        let mut pollfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let timeout_ms = i32::try_from(timeout.as_millis()).unwrap_or(i32::MAX);
        // SAFETY: `pollfd` points to one valid `libc::pollfd` entry.
        let rc = unsafe { libc::poll(&mut pollfd, 1, timeout_ms) };
        if rc < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                return Ok(TtyPollStatus::Interrupted);
            }
            return Err(error);
        }
        if rc == 0 {
            return Ok(TtyPollStatus::Timeout);
        }

        let hangup_or_err = pollfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0;
        let readable = pollfd.revents & libc::POLLIN != 0;
        if readable {
            return classify_readable_fd(fd);
        }
        if hangup_or_err {
            return Ok(TtyPollStatus::Disconnected);
        }
        Ok(TtyPollStatus::Timeout)
    }

    fn classify_readable_fd(fd: RawFd) -> io::Result<TtyPollStatus> {
        match readable_bytes(fd) {
            Ok(bytes) if bytes > 0 => Ok(TtyPollStatus::Ready),
            Ok(_) => Ok(TtyPollStatus::Disconnected),
            Err(error) if is_disconnect_error(&error) => Ok(TtyPollStatus::Disconnected),
            Err(error) => Err(error),
        }
    }

    pub(super) fn is_tty_disconnect_after_error(fd: RawFd, error: &io::Error) -> bool {
        is_disconnect_error(error)
            || matches!(
                poll_tty_fd(fd, Duration::ZERO),
                Ok(TtyPollStatus::Disconnected)
            )
    }

    pub(super) fn is_disconnect_error(error: &io::Error) -> bool {
        matches!(
            error.raw_os_error(),
            Some(libc::EIO | libc::ENXIO | libc::EBADF | libc::EPIPE)
        )
    }

    fn readable_bytes(fd: RawFd) -> io::Result<libc::c_int> {
        loop {
            let mut available: libc::c_int = 0;
            // SAFETY: `FIONREAD` writes a single `c_int` into `available`.
            let rc = unsafe { libc::ioctl(fd, libc::FIONREAD, &mut available) };
            if rc >= 0 {
                return Ok(available);
            }
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn drop_returns_within_bounded_timeout_when_worker_is_stuck() {
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let worker = InputThread::spawn_with(Duration::from_millis(30), move |_stop| {
            let _ = release_rx.recv();
        })
        .expect("spawn stuck test worker");

        let (dropped_tx, dropped_rx) = mpsc::channel();
        let started = Instant::now();
        let dropper = thread::spawn(move || {
            drop(worker);
            let _ = dropped_tx.send(started.elapsed());
        });

        let wait_result = dropped_rx.recv_timeout(Duration::from_millis(500));
        // Always release the worker before asserting so a regression cannot hang the test runner.
        let _ = release_tx.send(());
        let _ = dropper.join();

        let elapsed = wait_result.expect("InputThread::drop must not deadlock on a stuck worker");
        assert!(
            elapsed < Duration::from_millis(500),
            "InputThread::drop exceeded bounded timeout (elapsed={elapsed:?})"
        );
    }

    #[cfg(unix)]
    #[test]
    fn poll_tty_fd_detects_ready_timeout_and_disconnect_on_pty() {
        use std::ffi::CStr;
        use std::os::unix::io::RawFd;

        struct FdGuard(Option<RawFd>);
        impl FdGuard {
            fn close_now(&mut self) {
                if let Some(fd) = self.0.take() {
                    // SAFETY: closing an owned fd once.
                    unsafe { libc::close(fd) };
                }
            }
        }
        impl Drop for FdGuard {
            fn drop(&mut self) {
                self.close_now();
            }
        }

        fn set_cloexec(fd: RawFd) {
            // Prevent parallel tests spawning child processes from inheriting
            // the master/slave PTY fds and keeping the peer open after close.
            // SAFETY: setting `FD_CLOEXEC` on an owned valid fd.
            assert_eq!(
                unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) },
                0
            );
        }

        // SAFETY: POSIX PTY allocation sequence; each step checks return values.
        let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC) };
        assert!(
            master >= 0,
            "posix_openpt failed: {}",
            io::Error::last_os_error()
        );
        let mut master_guard = FdGuard(Some(master));
        set_cloexec(master);
        assert_eq!(
            unsafe { libc::grantpt(master) },
            0,
            "grantpt failed: {}",
            io::Error::last_os_error()
        );
        assert_eq!(
            unsafe { libc::unlockpt(master) },
            0,
            "unlockpt failed: {}",
            io::Error::last_os_error()
        );
        let slave_name = unsafe { libc::ptsname(master) };
        assert!(
            !slave_name.is_null(),
            "ptsname failed: {}",
            io::Error::last_os_error()
        );
        let slave_cstr = unsafe { CStr::from_ptr(slave_name) };
        let slave = unsafe {
            libc::open(
                slave_cstr.as_ptr(),
                libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
            )
        };
        assert!(
            slave >= 0,
            "open slave pty failed: {}",
            io::Error::last_os_error()
        );
        let _slave_guard = FdGuard(Some(slave));
        set_cloexec(slave);

        // Put the slave PTY in raw mode so a single written byte is immediately readable
        // without waiting for a newline in canonical mode.
        let mut termios: libc::termios = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::tcgetattr(slave, &mut termios) }, 0);
        unsafe { libc::cfmakeraw(&mut termios) };
        assert_eq!(
            unsafe { libc::tcsetattr(slave, libc::TCSANOW, &termios) },
            0
        );

        assert_eq!(
            unix::poll_tty_fd(slave, Duration::from_millis(5)).unwrap(),
            unix::TtyPollStatus::Timeout
        );

        let byte = b"a";
        // SAFETY: writing one byte to open PTY master fd.
        let written = unsafe { libc::write(master, byte.as_ptr().cast(), byte.len()) };
        assert_eq!(written, 1);
        assert_eq!(
            unix::poll_tty_fd(slave, Duration::from_millis(50)).unwrap(),
            unix::TtyPollStatus::Ready
        );

        let mut drained = [0u8; 4];
        // SAFETY: reading the byte we just wrote from slave fd.
        let read = unsafe { libc::read(slave, drained.as_mut_ptr().cast(), drained.len()) };
        assert_eq!(read, 1);
        assert_eq!(&drained[..1], b"a");

        master_guard.close_now();
        assert_eq!(
            unix::poll_tty_fd(slave, Duration::from_millis(50)).unwrap(),
            unix::TtyPollStatus::Disconnected
        );
    }

    #[cfg(unix)]
    #[test]
    fn poll_tty_fd_drains_unread_bytes_before_reporting_hangup() {
        use std::io::{Read, Write};
        use std::os::unix::io::AsRawFd;
        use std::os::unix::net::UnixStream;

        // `UnixStream::pair` opens CLOEXEC fds atomically, avoiding fd inheritance races
        // with parallel tests that spawn subprocesses.
        let (mut reader, mut writer) = UnixStream::pair().expect("unix stream pair");
        writer.write_all(b"z").expect("write byte");
        // Close writer while one unread byte remains buffered so poll sees POLLIN | POLLHUP.
        drop(writer);

        assert_eq!(
            unix::poll_tty_fd(reader.as_raw_fd(), Duration::from_millis(50)).unwrap(),
            unix::TtyPollStatus::Ready
        );
        let mut buf = [0u8; 4];
        assert_eq!(reader.read(&mut buf).expect("read buffered byte"), 1);
        assert_eq!(&buf[..1], b"z");
        assert_eq!(
            unix::poll_tty_fd(reader.as_raw_fd(), Duration::from_millis(50)).unwrap(),
            unix::TtyPollStatus::Disconnected
        );
    }

    #[cfg(unix)]
    #[test]
    fn non_disconnect_fionread_errors_are_not_classified_as_disconnect() {
        let non_disconnect = io::Error::from_raw_os_error(libc::ENOTTY);
        assert!(!unix::is_disconnect_error(&non_disconnect));
        let disconnect = io::Error::from_raw_os_error(libc::EIO);
        assert!(unix::is_disconnect_error(&disconnect));
    }
}
