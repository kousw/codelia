use super::client::wait_for_runtime_exit;
use std::io;
use std::process::Child;
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const GRACE: Duration = Duration::from_secs(5);
const EXIT_JOIN_GRACE: Duration = Duration::from_secs(2);
const POLL_SLICE: Duration = Duration::from_millis(20);

pub(super) struct ReaperHandle {
    child: Arc<Mutex<Child>>,
    worker: JoinHandle<io::Result<()>>,
}

impl ReaperHandle {
    // The connection owner closes stdin before handing the child over.
    pub(super) fn start(child: Child) -> io::Result<Self> {
        let child = Arc::new(Mutex::new(child));
        let shared = Arc::clone(&child);
        let worker = thread::Builder::new()
            .name("codelia-runtime-reaper".into())
            .spawn(move || {
                let deadline = Instant::now() + GRACE;
                loop {
                    {
                        let mut child = shared.lock().expect("runtime child lock");
                        if child.try_wait()?.is_some() {
                            return Ok(());
                        }
                        if Instant::now() >= deadline {
                            return wait_for_runtime_exit(&mut child, Duration::ZERO);
                        }
                    }
                    thread::sleep(POLL_SLICE);
                }
            });
        match worker {
            Ok(worker) => Ok(Self { child, worker }),
            Err(error) => {
                // No worker took ownership. Kill and reap before returning.
                let mut child = child.lock().expect("runtime child lock");
                wait_for_runtime_exit(&mut child, Duration::ZERO)?;
                Err(error)
            }
        }
    }

    fn kill(&self) -> io::Result<()> {
        wait_for_runtime_exit(
            &mut self.child.lock().expect("runtime child lock"),
            Duration::ZERO,
        )
    }

    fn join(self) -> io::Result<()> {
        self.worker
            .join()
            .map_err(|_| io::Error::other("runtime reaper panicked"))?
    }
}

pub(super) fn join_finished(reapers: &mut Vec<ReaperHandle>) -> io::Result<()> {
    let mut result = Ok(());
    let mut index = 0;
    while index < reapers.len() {
        if reapers[index].worker.is_finished() {
            result = result.and(reapers.swap_remove(index).join());
        } else {
            index += 1;
        }
    }
    result
}

pub(super) fn join_on_exit(mut reapers: Vec<ReaperHandle>) -> io::Result<()> {
    let deadline = Instant::now() + EXIT_JOIN_GRACE;
    let mut result = Ok(());
    while !reapers.is_empty() {
        result = result.and(join_finished(&mut reapers));
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            for reaper in &reapers {
                result = result.and(reaper.kill());
            }
            for reaper in reapers {
                result = result.and(reaper.join());
            }
            return result;
        }
        if !reapers.is_empty() {
            thread::sleep(remaining.min(POLL_SLICE));
        }
    }
    result
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn exit_kills_and_reaps_a_runtime_that_ignores_stdin_eof() {
        use std::process::Command;

        let child = Command::new("sleep").arg("60").spawn().unwrap();
        let pid = child.id() as libc::pid_t;
        let reaper = ReaperHandle::start(child).unwrap();
        join_on_exit(vec![reaper]).unwrap();

        // A process this test has already reaped is no longer waitable.
        assert_eq!(
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), libc::WNOHANG) },
            -1
        );
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
}
