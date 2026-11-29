use super::client::RUNTIME_STDERR_PREFIX;
use super::launch::{checkout_spawn_path, RuntimeLaunch};
use super::reaper::{self, ReaperHandle};
use super::{
    parse_runtime_output_with_history, send_initialize, send_task_list, send_worktree_list,
    spawn_runtime, RpcResponse, RuntimeMsg, RuntimeTx,
};
use crate::app::state::worktree_branch_label;
use crate::protocol::{
    self, methods, ClientRequest, InitializeResult, TaskState, WorktreeEntry, WorktreeListResult,
};
use std::cell::Cell;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command};
use std::rc::Rc;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CANDIDATE_LINES_PER_TICK: usize = 300;
const MAX_PRE_PROMOTION_PROTOCOL_MESSAGES: usize = 300;
const MAX_PRE_PROMOTION_STDERR_LINES: usize = 30;

type Notifier = Arc<dyn Fn() + Send + Sync>;

pub(crate) struct RuntimeHost {
    active: RuntimeConnection,
    preflight: Option<Preflight>,
    pending: Option<PendingRuntimeSwitch>,
    reapers: Vec<ReaperHandle>,
    reaper_error: Option<io::Error>,
    launch: RuntimeLaunch,
    notify: Notifier,
    ids: Rc<Cell<u64>>,
    next_generation: u64,
}

struct RuntimeConnection {
    generation: u64,
    child: Child,
    tx: ConnectionTx,
    rx: mpsc::Receiver<String>,
    cwd: PathBuf,
}

struct ConnectionTx {
    stdin: BufWriter<ChildStdin>,
    ids: Rc<Cell<u64>>,
}

impl RuntimeTx for ConnectionTx {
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
        self.stdin.write_all(line.as_bytes())?;
        self.stdin.flush()
    }
}

impl RuntimeConnection {
    fn spawn(
        command: Command,
        generation: u64,
        cwd: PathBuf,
        ids: Rc<Cell<u64>>,
        notify: Notifier,
    ) -> io::Result<Self> {
        let (child, stdin, rx) = spawn_runtime(command, Some(notify))?;
        Ok(Self {
            generation,
            child,
            tx: ConnectionTx { stdin, ids },
            rx,
            cwd,
        })
    }

    fn close(self) -> Child {
        // Drop stdin for EOF, along with this generation's output receiver.
        self.child
    }
}

pub(crate) struct WorktreeOpenTarget {
    path: PathBuf,
    primary_root: PathBuf,
    kind: CheckoutKind,
    pub(crate) branch: String,
    pub(crate) active: bool,
}

enum CheckoutKind {
    Managed,
    Main,
}

impl WorktreeOpenTarget {
    pub(crate) fn from_entry(
        entry: &WorktreeEntry,
        primary_root: Option<&str>,
    ) -> Result<Self, &'static str> {
        Ok(Self {
            path: canonical_absolute(&entry.path)
                .ok_or("The checkout directory is unavailable or its path is not absolute.")?,
            primary_root: primary_root
                .and_then(canonical_absolute)
                .ok_or("The primary checkout directory could not be verified.")?,
            kind: if entry.is_main {
                CheckoutKind::Main
            } else {
                CheckoutKind::Managed
            },
            branch: worktree_branch_label(entry).to_owned(),
            active: entry.active,
        })
    }

    fn verify(&self, list: &WorktreeListResult) -> Result<(), &'static str> {
        if canonical_absolute(&list.current_workspace_root).as_ref() != Some(&self.path) {
            return Err("The new runtime reported a different workspace root.");
        }
        if list
            .primary_root
            .as_deref()
            .and_then(canonical_absolute)
            .as_ref()
            != Some(&self.primary_root)
        {
            return Err("The new runtime reported a different primary checkout root.");
        }
        if !list.worktrees.iter().any(|entry| {
            entry.is_current
                && !entry.prunable
                && match self.kind {
                    CheckoutKind::Managed => entry.managed && !entry.is_main,
                    CheckoutKind::Main => entry.is_main,
                }
                && canonical_absolute(&entry.path).as_ref() == Some(&self.path)
        }) {
            return Err("The new runtime reported a different checkout kind.");
        }
        Ok(())
    }
}

fn canonical_absolute(path: &str) -> Option<PathBuf> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    path.canonicalize().ok()
}

struct Preflight {
    target: WorktreeOpenTarget,
    request_id: String,
    deadline: Instant,
}

struct PendingRuntimeSwitch {
    target: WorktreeOpenTarget,
    connection: RuntimeConnection,
    phase: SwitchPhase,
    startup_messages: Vec<RuntimeMsg>,
    buffered_protocol_messages: usize,
    buffered_stderr_lines: usize,
    request_id: String,
    deadline: Instant,
}

enum SwitchPhase {
    AwaitingInitialize,
    AwaitingWorktreeVerify(Box<InitializeResult>),
}

pub(crate) struct RuntimePromotion {
    pub(crate) previous_cwd: PathBuf,
    pub(crate) current_cwd: PathBuf,
    pub(crate) target: WorktreeOpenTarget,
    pub(crate) initialize: InitializeResult,
    pub(crate) worktrees: WorktreeListResult,
    pub(crate) startup_messages: Vec<RuntimeMsg>,
}

impl RuntimeHost {
    pub(crate) fn start(launch: RuntimeLaunch, notify: Notifier) -> io::Result<Self> {
        let ids = Rc::new(Cell::new(0));
        let active = RuntimeConnection::spawn(
            launch.initial_command(),
            0,
            launch.startup_cwd.clone(),
            ids.clone(),
            notify.clone(),
        )?;
        Ok(Self {
            active,
            preflight: None,
            pending: None,
            reapers: Vec::new(),
            reaper_error: None,
            launch,
            notify,
            ids,
            next_generation: 1,
        })
    }

    pub(crate) fn active_parts(&mut self) -> (&mpsc::Receiver<String>, &mut dyn RuntimeTx) {
        (&self.active.rx, &mut self.active.tx)
    }

    pub(crate) fn child_pid(&self) -> u32 {
        self.active.child.id()
    }

    pub(crate) fn child_exit(&mut self) -> Option<String> {
        match self.active.child.try_wait() {
            Ok(status) => status.map(|status| status.to_string()),
            Err(_) => Some("could not check runtime process status".into()),
        }
    }

    pub(crate) fn switched_cwd(&self) -> Option<&Path> {
        (self.active.generation != 0).then_some(&self.active.cwd)
    }

    pub(crate) fn begin(&mut self, target: WorktreeOpenTarget) -> Result<(), &'static str> {
        if let Some(reason) = self.launch.availability.block() {
            return Err(reason);
        }
        if self.preflight.is_some() || self.pending.is_some() {
            return Err("A checkout is already opening.");
        }
        let request_id = self.active.tx.next_id();
        send_task_list(&mut self.active.tx, &request_id)
            .map_err(|_| "Could not send task.list to check for background tasks.")?;
        self.preflight = Some(Preflight {
            target,
            request_id,
            deadline: Instant::now() + RPC_TIMEOUT,
        });
        Ok(())
    }

    pub(crate) fn preflight_id(&self) -> Option<&str> {
        self.preflight
            .as_ref()
            .map(|check| check.request_id.as_str())
    }

    pub(crate) fn poll_switch(
        &mut self,
        preflight_response: Option<RpcResponse>,
        source_block: Option<&'static str>,
    ) -> Option<Result<RuntimePromotion, &'static str>> {
        let reaped = reaper::join_finished(&mut self.reapers);
        self.record_reaper_result(reaped);
        if self.preflight.is_none() && self.pending.is_none() {
            return None;
        }

        let result = match source_block {
            Some(reason) => Err(reason),
            None => self.advance_switch(preflight_response),
        };
        match result {
            Ok(None) => None,
            Ok(Some((initialize, worktrees))) => {
                let pending = self.pending.take().expect("verified runtime");
                let old = std::mem::replace(&mut self.active, pending.connection);
                let previous_cwd = old.cwd.clone();
                let current_cwd = self.active.cwd.clone();
                self.retire(old);
                Some(Ok(RuntimePromotion {
                    previous_cwd,
                    current_cwd,
                    target: pending.target,
                    initialize,
                    worktrees,
                    startup_messages: pending.startup_messages,
                }))
            }
            Err(reason) => {
                self.cancel_switch();
                Some(Err(reason))
            }
        }
    }

    fn advance_switch(
        &mut self,
        preflight_response: Option<RpcResponse>,
    ) -> Result<Option<(InitializeResult, WorktreeListResult)>, &'static str> {
        if let Some(check) = &self.preflight {
            if let Some(response) = preflight_response.filter(|r| r.id == check.request_id) {
                check_tasks(response)?;
                let check = self.preflight.take().expect("checked preflight");
                self.spawn_candidate(check.target)?;
            } else if Instant::now() >= check.deadline {
                return Err("task.list timed out while checking for background tasks.");
            }
        }
        self.pending
            .as_mut()
            .map_or(Ok(None), PendingRuntimeSwitch::poll)
    }

    fn spawn_candidate(&mut self, target: WorktreeOpenTarget) -> Result<(), &'static str> {
        let cwd = checkout_spawn_path(&target.path)?;
        let command = self.launch.respawn_command(&cwd)?;
        let generation = self.next_generation;
        self.next_generation += 1;
        let mut connection = RuntimeConnection::spawn(
            command,
            generation,
            cwd,
            self.ids.clone(),
            self.notify.clone(),
        )
        .map_err(|_| "Could not start the runtime in the selected checkout.")?;
        let request_id = connection.tx.next_id();
        let sent = send_initialize(&mut connection.tx, &request_id);
        self.pending = Some(PendingRuntimeSwitch {
            target,
            connection,
            phase: SwitchPhase::AwaitingInitialize,
            startup_messages: Vec::new(),
            buffered_protocol_messages: 0,
            buffered_stderr_lines: 0,
            request_id,
            deadline: Instant::now() + RPC_TIMEOUT,
        });
        sent.map_err(|_| "Could not send initialize to the new runtime.")
    }

    fn retire(&mut self, connection: RuntimeConnection) {
        match ReaperHandle::start(connection.close()) {
            Ok(handle) => self.reapers.push(handle),
            Err(error) => self.record_reaper_result(Err(error)),
        }
    }

    pub(crate) fn cancel_switch(&mut self) {
        self.preflight = None;
        self.discard_pending();
    }

    fn discard_pending(&mut self) {
        if let Some(pending) = self.pending.take() {
            self.retire(pending.connection);
        }
    }

    fn record_reaper_result(&mut self, result: io::Result<()>) {
        if let Err(error) = result {
            self.reaper_error.get_or_insert(error);
        }
    }

    pub(crate) fn shutdown(mut self) -> io::Result<()> {
        self.discard_pending();
        let mut active = self.active.close();
        let started = Instant::now();
        let retired = reaper::join_on_exit(self.reapers);
        let remaining = Duration::from_secs(5).saturating_sub(started.elapsed());
        let active = super::client::wait_for_runtime_exit(&mut active, remaining);
        retired
            .and(active)
            .and(self.reaper_error.map_or(Ok(()), Err))
    }
}

impl PendingRuntimeSwitch {
    fn poll(&mut self) -> Result<Option<(InitializeResult, WorktreeListResult)>, &'static str> {
        ensure_running(&mut self.connection.child)?;
        for _ in 0..MAX_CANDIDATE_LINES_PER_TICK {
            let line = match self.connection.rx.try_recv() {
                Ok(line) => line,
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    return Err("The new runtime closed its connection before verification.");
                }
            };
            if line.starts_with(RUNTIME_STDERR_PREFIX) {
                if self.buffered_stderr_lines < MAX_PRE_PROMOTION_STDERR_LINES {
                    self.buffered_stderr_lines += 1;
                    self.startup_messages
                        .push(parse_runtime_output_with_history(&line, false, None));
                }
                continue;
            }
            let response = match parse_runtime_output_with_history(&line, false, None) {
                RuntimeMsg::RpcResponse(response) if response.id == self.request_id => response,
                RuntimeMsg::RpcResponse(_) | RuntimeMsg::Ignored => continue,
                message => {
                    // Initialization can issue an onboarding prompt before
                    // verification completes. Deliver it only upon promotion.
                    if self.buffered_protocol_messages >= MAX_PRE_PROMOTION_PROTOCOL_MESSAGES {
                        return Err(
                            "The new runtime emitted too many messages before verification.",
                        );
                    }
                    self.buffered_protocol_messages += 1;
                    self.startup_messages.push(message);
                    continue;
                }
            };
            match &self.phase {
                SwitchPhase::AwaitingInitialize => {
                    let initialize = verified_result::<methods::Initialize>(response)
                        .ok_or("The new runtime did not return a valid initialize result.")?;
                    let id = self.connection.tx.next_id();
                    send_worktree_list(&mut self.connection.tx, &id)
                        .map_err(|_| "Could not send worktree.list to the new runtime.")?;
                    self.request_id = id;
                    self.phase = SwitchPhase::AwaitingWorktreeVerify(Box::new(initialize));
                    self.deadline = Instant::now() + RPC_TIMEOUT;
                }
                SwitchPhase::AwaitingWorktreeVerify(initialize) => {
                    let list = verified_result::<methods::WorktreeList>(response)
                        .ok_or("The new runtime did not return a valid worktree.list result.")?;
                    self.target.verify(&list)?;
                    ensure_running(&mut self.connection.child)?;
                    return Ok(Some((initialize.as_ref().clone(), list)));
                }
            }
        }
        if Instant::now() >= self.deadline {
            return Err(match self.phase {
                SwitchPhase::AwaitingInitialize => "The new runtime timed out during initialize.",
                SwitchPhase::AwaitingWorktreeVerify(_) => {
                    "The new runtime timed out while verifying the checkout."
                }
            });
        }
        Ok(None)
    }
}

fn ensure_running(child: &mut Child) -> Result<(), &'static str> {
    match child.try_wait() {
        Ok(None) => Ok(()),
        _ => Err("The new runtime exited before checkout verification finished."),
    }
}

fn verified_result<R: ClientRequest>(response: RpcResponse) -> Option<R::Result> {
    if response.error.is_some() {
        return None;
    }
    protocol::decode_result::<R>(response.result?).ok()
}

fn check_tasks(response: RpcResponse) -> Result<(), &'static str> {
    let result = verified_result::<methods::TaskList>(response)
        .ok_or("task.list failed; background tasks could not be checked.")?;
    let runtime_active_count = result.runtime_active_count.ok_or(
        "The current runtime did not report runtime_active_count; background tasks in other sessions could not be checked.",
    )?;
    if runtime_active_count != 0
        || result.tasks.iter().any(|task| {
            !matches!(
                task.state,
                TaskState::Completed | TaskState::Failed | TaskState::Cancelled
            )
        })
    {
        return Err("A background task is still active. Wait for it to finish or cancel it.");
    }
    Ok(())
}

#[cfg(all(test, unix))]
pub(crate) mod tests;
