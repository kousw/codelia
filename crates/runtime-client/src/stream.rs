mod writer;

use self::writer::QueuedWriter;
use codelia_protocol::{ClientRequest, ServerRequestReply};
use std::cell::Cell;
use std::io::{self, BufRead, BufReader};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub type WakeCallback = Arc<dyn Fn() + Send + Sync>;
pub const RUNTIME_STDERR_PREFIX: &str = "[runtime]";

/// Runtime RPC transport and request ID allocator. A successful send means
/// the line was queued for delivery on the background writer thread.
///
/// An error returned from `send_line` means the writer is permanently retired
/// and delivery outcome is unknown; callers must treat state as uncertain
/// rather than retrying blindly.
pub trait RuntimeTx {
    fn next_id(&mut self) -> String;
    fn send_line(&mut self, line: &str) -> io::Result<()>;
}

/// An ordered NDJSON channel and its request writer. Diagnostics may be
/// multiplexed as lines prefixed by `RUNTIME_STDERR_PREFIX`.
pub trait WorkspaceStream {
    fn parts(&mut self) -> (&Receiver<String>, &mut dyn RuntimeTx);
}

pub struct StdioCommandStream {
    child: Child,
    tx: StdioTx,
    lines: Receiver<String>,
    stdout_closed: Arc<AtomicBool>,
}

struct StdioTx {
    writer: QueuedWriter,
    ids: Rc<Cell<u64>>,
}

impl RuntimeTx for StdioTx {
    fn next_id(&mut self) -> String {
        let id = self
            .ids
            .get()
            .checked_add(1)
            .expect("runtime request IDs exhausted");
        self.ids.set(id);
        id.to_string()
    }

    fn send_line(&mut self, line: &str) -> io::Result<()> {
        self.writer.send(line)
    }
}

impl WorkspaceStream for StdioCommandStream {
    fn parts(&mut self) -> (&Receiver<String>, &mut dyn RuntimeTx) {
        (&self.lines, &mut self.tx)
    }
}

impl StdioCommandStream {
    /// The caller selects the executable, arguments, and environment.
    pub fn spawn(command: Command, on_line: Option<WakeCallback>) -> io::Result<Self> {
        Self::spawn_with_ids(command, on_line, Rc::new(Cell::new(0)), None)
    }

    pub fn spawn_with_startup(
        command: Command,
        on_line: Option<WakeCallback>,
        startup: &str,
    ) -> io::Result<Self> {
        Self::spawn_with_ids(command, on_line, Rc::new(Cell::new(0)), Some(startup))
    }

    pub(crate) fn spawn_with_ids(
        mut command: Command,
        on_line: Option<WakeCallback>,
        ids: Rc<Cell<u64>>,
        startup: Option<&str>,
    ) -> io::Result<Self> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn()?;
        let stdin = child.stdin.take().expect("stdin missing");
        let writer = match QueuedWriter::start(stdin, on_line.clone()) {
            Ok(writer) => writer,
            Err(error) => {
                crate::ReaperHandle::start(child)?;
                return Err(error);
            }
        };
        let stdout = child.stdout.take().expect("stdout missing");
        let stderr = child.stderr.take().expect("stderr missing");
        let (tx, lines) = mpsc::channel();
        let stdout_closed = Arc::new(AtomicBool::new(false));
        spawn_reader(
            stdout,
            None,
            tx.clone(),
            on_line.clone(),
            Some(stdout_closed.clone()),
            false,
        );
        spawn_reader(
            stderr,
            Some(RUNTIME_STDERR_PREFIX),
            tx,
            on_line,
            None,
            startup.is_some(),
        );
        let mut stream = Self {
            child,
            tx: StdioTx { writer, ids },
            lines,
            stdout_closed,
        };
        if let Some(line) = startup {
            if let Err(error) = stream.tx.send_line(line) {
                // Retire this connection after the startup send failed.
                crate::ReaperHandle::start(stream.close())?;
                return Err(error);
            }
        }
        Ok(stream)
    }

    pub fn stdout_closed(&self) -> bool {
        self.stdout_closed.load(Ordering::Acquire)
    }

    pub fn write_error(&self) -> Option<&io::Error> {
        self.tx.writer.error()
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// Stop accepting writes before handing the process off for reaping.
    pub fn close(self) -> Child {
        drop(self.tx);
        self.child
    }
}

fn spawn_reader<T: std::io::Read + Send + 'static>(
    reader: T,
    prefix: Option<&'static str>,
    tx: mpsc::Sender<String>,
    on_line: Option<WakeCallback>,
    closed: Option<Arc<AtomicBool>>,
    verbatim: bool,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = if verbatim {
                        line.trim_end_matches(['\r', '\n'])
                    } else {
                        line.trim_end()
                    };
                    if trimmed.is_empty() && !verbatim {
                        continue;
                    }
                    let output = if let Some(tag) = prefix {
                        if !verbatim && trimmed.starts_with(tag) {
                            trimmed.to_owned()
                        } else {
                            format!("{tag} {trimmed}")
                        }
                    } else {
                        trimmed.to_string()
                    };
                    // Drain the old pipes after a switch so the runtime can finish
                    // writing shutdown diagnostics while it handles stdin EOF.
                    if tx.send(output).is_ok() {
                        if let Some(notify) = &on_line {
                            notify();
                        }
                    }
                }
                Err(_) => break,
            }
        }
        if let Some(closed) = closed {
            closed.store(true, Ordering::Release);
        }
        // Publish channel closure before waking a consumer that is waiting for EOF.
        drop(tx);
        if let Some(notify) = on_line {
            notify();
        }
    });
}

pub(crate) fn wait_for_runtime_exit(child: &mut Child, grace: Duration) -> io::Result<()> {
    let deadline = Instant::now() + grace;
    loop {
        if child.try_wait()?.is_some() {
            return Ok(());
        }
        if Instant::now() >= deadline {
            break;
        }
        thread::sleep(
            Duration::from_millis(20).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    if let Err(error) = child.kill() {
        if child.try_wait()?.is_none() {
            return Err(error);
        }
    }
    child.wait()?;
    Ok(())
}

/// Writes a catalogued UI -> runtime request.
pub fn send_request<R: ClientRequest>(
    tx: &mut dyn RuntimeTx,
    id: &str,
    params: &R::Params,
) -> std::io::Result<()> {
    tx.send_line(&codelia_protocol::request_line::<R>(id, params))
}

/// Writes the result of a catalogued runtime -> UI request.
pub fn send_reply<R: ServerRequestReply>(
    tx: &mut dyn RuntimeTx,
    id: &str,
    result: &R::Result,
) -> std::io::Result<()> {
    tx.send_line(&codelia_protocol::reply_line::<R>(id, result))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn command_round_trips_lines_and_finishes_when_stdin_closes() {
        let mut command = Command::new("sh");
        command.args([
            "-c",
            r#"IFS= read -r line; printf '%s\n' "$line"; cat >&2; printf 'cleaned\n'"#,
        ]);
        let mut stream = StdioCommandStream::spawn(command, None).unwrap();
        stream.parts().1.send_line("request\n").unwrap();
        assert_eq!(
            stream
                .parts()
                .0
                .recv_timeout(Duration::from_secs(1))
                .unwrap(),
            "request"
        );
        let StdioCommandStream {
            mut child,
            tx,
            lines,
            ..
        } = stream;
        drop(tx); // EOF lets the fixture finish.
        wait_for_runtime_exit(&mut child, Duration::from_secs(2)).unwrap();
        assert_eq!(
            lines.recv_timeout(Duration::from_secs(1)).unwrap(),
            "cleaned"
        );
        assert!(child.try_wait().unwrap().unwrap().success());
    }

    #[test]
    fn local_and_ssh_writes_stop_at_the_queue_limits_without_waiting_for_stdin() {
        for use_startup in [false, true] {
            for (len, max_attempts, expected) in [
                (64 * 1024, writer::MAX_QUEUED_LINES + 16, "queue is full"),
                (writer::MAX_OUTSTANDING_BYTES / 4, 5, "byte limit exceeded"),
            ] {
                let mut command = Command::new("sleep");
                command.arg("5");
                let mut stream = if use_startup {
                    StdioCommandStream::spawn_with_startup(command, None, "startup\n").unwrap()
                } else {
                    StdioCommandStream::spawn(command, None).unwrap()
                };
                let mut line = "x".repeat(len - 1);
                line.push('\n');
                let started = Instant::now();
                let error = (0..max_attempts).find_map(|_| stream.parts().1.send_line(&line).err());
                let elapsed = started.elapsed();
                let mut child = stream.close();
                wait_for_runtime_exit(&mut child, Duration::ZERO).unwrap();

                let error = error.expect("the non-reading child should cause backpressure");
                assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
                assert!(error.to_string().contains(expected));
                assert!(
                    elapsed < Duration::from_secs(2),
                    "send blocked for {elapsed:?}"
                );
            }
        }
    }

    #[test]
    fn ssh_writer_failure_is_reported_while_child_stdout_is_still_open() {
        let mut command = Command::new("sh");
        command.args(["-c", "read startup; exec 0<&-; echo ready; exec sleep 5"]);
        let mut stream =
            StdioCommandStream::spawn_with_startup(command, None, "startup\n").unwrap();
        let (rx, tx) = stream.parts();
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "ready");
        let _first_failure = tx.send_line("request\n");
        let deadline = Instant::now() + Duration::from_secs(2);
        while stream.write_error().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let stdout_closed = stream.stdout_closed();
        let error = stream.parts().1.send_line("later\n").unwrap_err();
        let mut child = stream.close();
        wait_for_runtime_exit(&mut child, Duration::ZERO).unwrap();

        assert!(!stdout_closed);
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
    }

    #[test]
    fn runtime_shutdown_kills_and_reaps_unresponsive_child() {
        let mut command = Command::new("sh");
        command.args(["-c", "while :; do :; done"]);
        let mut child = StdioCommandStream::spawn(command, None).unwrap().close();
        wait_for_runtime_exit(&mut child, Duration::from_millis(60)).unwrap();
        assert!(!child.try_wait().unwrap().unwrap().success());
    }
}
