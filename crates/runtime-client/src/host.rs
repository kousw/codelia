use crate::reaper::{join_finished, join_on_exit};
use crate::stream::wait_for_runtime_exit;
use crate::{ReaperHandle, StdioCommandStream, WakeCallback};
use std::cell::Cell;
use std::io;
use std::process::Command;
use std::rc::Rc;
use std::time::{Duration, Instant};

pub struct RuntimeConnection<T> {
    pub stream: StdioCommandStream,
    pub target: T,
    pub generation: u64,
}

/// Owns the active stdio generation, allocates isolated candidates and reaps
/// retired processes. The caller drives the handshake and verifies candidates.
pub struct RuntimeHost<T> {
    active: Option<RuntimeConnection<T>>,
    reapers: Vec<ReaperHandle>,
    reaper_error: Option<io::Error>,
    next_generation: u64,
    ids: Rc<Cell<u64>>,
    notify: WakeCallback,
}

impl<T> RuntimeHost<T> {
    pub fn start(command: Command, target: T, notify: WakeCallback) -> io::Result<Self> {
        let mut host = Self::new(notify);
        let connection = host.spawn_candidate(command, target, None)?;
        host.active = Some(connection);
        Ok(host)
    }

    pub fn new(notify: WakeCallback) -> Self {
        Self {
            active: None,
            reapers: Vec::new(),
            reaper_error: None,
            next_generation: 0,
            ids: Rc::new(Cell::new(0)),
            notify,
        }
    }

    pub fn active(&self) -> Option<&RuntimeConnection<T>> {
        self.active.as_ref()
    }

    pub fn active_mut(&mut self) -> Option<&mut RuntimeConnection<T>> {
        self.active.as_mut()
    }

    pub fn spawn_candidate(
        &mut self,
        command: Command,
        target: T,
        startup: Option<&str>,
    ) -> io::Result<RuntimeConnection<T>> {
        let generation = self.next_generation;
        self.next_generation += 1;
        let stream = StdioCommandStream::spawn_with_ids(
            command,
            Some(self.notify.clone()),
            self.ids.clone(),
            startup,
        )?;
        Ok(RuntimeConnection {
            stream,
            target,
            generation,
        })
    }

    pub fn promote(&mut self, candidate: RuntimeConnection<T>) -> Option<T> {
        self.active.replace(candidate).map(|old| {
            self.reap(old.stream);
            old.target
        })
    }

    pub fn disconnect(&mut self) {
        if let Some(old) = self.active.take() {
            self.reap(old.stream);
        }
    }

    pub fn retire(&mut self, candidate: RuntimeConnection<T>) {
        self.reap(candidate.stream);
    }

    fn reap(&mut self, stream: StdioCommandStream) {
        match ReaperHandle::start(stream.close()) {
            Ok(handle) => self.reapers.push(handle),
            Err(error) => self.record_reaper_result(Err(error)),
        }
    }

    pub fn poll_reapers(&mut self) {
        let result = join_finished(&mut self.reapers);
        self.record_reaper_result(result);
    }

    pub fn reaping_count(&self) -> usize {
        self.reapers.len()
    }

    fn record_reaper_result(&mut self, result: io::Result<()>) {
        if let Err(error) = result {
            self.reaper_error.get_or_insert(error);
        }
    }

    pub fn shutdown(self) -> io::Result<()> {
        let active = self.active.map(|connection| connection.stream.close());
        let started = Instant::now();
        let retired = join_on_exit(self.reapers);
        let remaining = Duration::from_secs(5).saturating_sub(started.elapsed());
        let active = active.map_or(Ok(()), |mut child| {
            wait_for_runtime_exit(&mut child, remaining)
        });
        retired
            .and(active)
            .and(self.reaper_error.map_or(Ok(()), Err))
    }
}
