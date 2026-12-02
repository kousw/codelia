use super::WakeCallback;
use std::io::{self, Write};
use std::process::ChildStdin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, OnceLock};
use std::thread;

pub(super) const MAX_QUEUED_LINES: usize = 64;
// Include the line currently being written in the byte budget.
pub(super) const MAX_OUTSTANDING_BYTES: usize = 32 * 1024 * 1024;

#[derive(Default)]
struct WriterState {
    outstanding_bytes: AtomicUsize,
    retired: AtomicBool,
    error: OnceLock<io::Error>,
}

pub(super) struct QueuedWriter {
    sender: SyncSender<String>,
    queue_error: Option<io::Error>,
    state: Arc<WriterState>,
}

impl QueuedWriter {
    pub(super) fn start(mut stdin: ChildStdin, on_error: Option<WakeCallback>) -> io::Result<Self> {
        let (sender, receiver) = mpsc::sync_channel::<String>(MAX_QUEUED_LINES);
        let state = Arc::new(WriterState::default());
        let worker = state.clone();
        thread::Builder::new()
            .name("codelia-runtime-writer".into())
            .spawn(move || {
                while let Ok(line) = receiver.recv() {
                    if worker.retired.load(Ordering::Acquire) {
                        break;
                    }
                    let result = stdin.write_all(line.as_bytes());
                    worker
                        .outstanding_bytes
                        .fetch_sub(line.len(), Ordering::Release);
                    if let Err(error) = result {
                        let _ = worker
                            .error
                            .set(io::Error::new(io::ErrorKind::BrokenPipe, error.to_string()));
                        if let Some(notify) = &on_error {
                            notify();
                        }
                        break;
                    }
                }
            })?;
        Ok(Self {
            sender,
            state,
            queue_error: None,
        })
    }

    pub(super) fn error(&self) -> Option<&io::Error> {
        self.queue_error.as_ref().or_else(|| self.state.error.get())
    }

    pub(super) fn send(&mut self, line: &str) -> io::Result<()> {
        if let Some(error) = self.error() {
            return Err(io::Error::new(error.kind(), error.to_string()));
        }
        let queued = self.state.outstanding_bytes.load(Ordering::Acquire);
        if line.len() > MAX_OUTSTANDING_BYTES - queued {
            return self.fail(
                io::ErrorKind::BrokenPipe,
                "runtime write byte limit exceeded",
            );
        }
        self.state
            .outstanding_bytes
            .fetch_add(line.len(), Ordering::Release);
        match self.sender.try_send(line.to_owned()) {
            Ok(()) => Ok(()),
            Err(error) => {
                self.state
                    .outstanding_bytes
                    .fetch_sub(line.len(), Ordering::Release);
                match error {
                    TrySendError::Full(_) => {
                        self.fail(io::ErrorKind::BrokenPipe, "runtime write queue is full")
                    }
                    TrySendError::Disconnected(_) => {
                        self.fail(io::ErrorKind::BrokenPipe, "runtime writer has exited")
                    }
                }
            }
        }
    }

    fn fail(&mut self, kind: io::ErrorKind, message: &'static str) -> io::Result<()> {
        self.queue_error = Some(io::Error::new(kind, message));
        self.state.retired.store(true, Ordering::Release);
        Err(io::Error::new(kind, message))
    }
}

impl Drop for QueuedWriter {
    fn drop(&mut self) {
        // Retiring the generation suppresses queued writes. The child reaper
        // releases a writer already blocked in an OS pipe write.
        self.state.retired.store(true, Ordering::Release);
    }
}
