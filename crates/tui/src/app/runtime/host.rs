use super::launch::{checkout_spawn_path, RuntimeLaunch};
use super::{
    parse_runtime_output_with_history, send_initialize, send_remote_initialize, send_task_list,
    send_worktree_list, RpcResponse, RuntimeMsg, RuntimeTx,
};
use crate::protocol::{
    self, methods, ClientRequest, InitializeResult, TaskState, WorktreeListResult,
};
use codelia_runtime_client::{
    sanitize_remote_display, RemoteTarget, RuntimeConnection, RuntimeHost as ClientHost,
    RuntimeTarget, SshExecConfig, StdioCommandStream, WakeCallback, WorkspaceStream,
    RUNTIME_STDERR_PREFIX,
};
use std::io;
use std::path::Path;
use std::process::Command;
use std::sync::mpsc;
use std::time::{Duration, Instant};

mod checkout;
use checkout::CheckoutPath;
pub(crate) use checkout::WorktreeOpenTarget;

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CANDIDATE_LINES_PER_TICK: usize = 300;
const MAX_PRE_PROMOTION_PROTOCOL_MESSAGES: usize = 300;
const MAX_PRE_PROMOTION_STDERR_LINES: usize = 30;

pub(crate) struct RuntimeHost {
    client: ClientHost<RuntimeTarget>,
    preflight: Option<Preflight>,
    pending: Option<PendingRuntimeSwitch>,
    launch: Launch,
    offline_lines: mpsc::Receiver<String>,
    offline_tx: OfflineTx,
}

enum Launch {
    Local(RuntimeLaunch),
    Ssh(SshExecConfig),
}

struct OfflineTx;

impl RuntimeTx for OfflineTx {
    fn next_id(&mut self) -> String {
        "disconnected".into()
    }

    fn send_line(&mut self, _: &str) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::NotConnected,
            "SSH runtime is disconnected",
        ))
    }
}

fn local_runtime_command(mut command: Command) -> Command {
    let mut args = command.get_args();
    let standalone = args.next().is_some_and(|arg| arg == "runtime")
        && args.next().is_some_and(|arg| arg == "stdio");
    let bun = Path::new(command.get_program())
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("bun") || name.eq_ignore_ascii_case("bun.exe")
        });
    if standalone || bun {
        let bun_env_keys: Vec<_> = std::env::vars_os()
            .map(|(key, _)| key)
            .chain(command.get_envs().map(|(key, _)| key.to_os_string()))
            .filter(|key| {
                let key = key.to_string_lossy();
                key.starts_with("BUN_")
                    || (cfg!(windows)
                        && key
                            .get(..4)
                            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("BUN_")))
            })
            .collect();
        for key in bun_env_keys {
            command.env_remove(key);
        }
    }
    command.env(
        "CODELIA_NATIVE_TUI_PARENT_PID",
        std::process::id().to_string(),
    );
    command
}

struct Preflight {
    target: WorktreeOpenTarget,
    request_id: String,
    deadline: Instant,
}

struct PendingRuntimeSwitch {
    target: WorktreeOpenTarget,
    connection: RuntimeConnection<RuntimeTarget>,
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
    pub(crate) previous: RuntimeTarget,
    pub(crate) current: RuntimeTarget,
    pub(crate) generation: u64,
    pub(crate) target: WorktreeOpenTarget,
    pub(crate) initialize: InitializeResult,
    pub(crate) worktrees: WorktreeListResult,
    pub(crate) startup_messages: Vec<RuntimeMsg>,
}

impl RuntimeHost {
    pub(crate) fn start(launch: RuntimeLaunch, notify: WakeCallback) -> io::Result<Self> {
        let client = ClientHost::start(
            local_runtime_command(launch.initial_command()),
            RuntimeTarget::Local {
                cwd: launch.startup_cwd.clone(),
            },
            notify,
        )?;
        Ok(Self {
            client,
            preflight: None,
            pending: None,
            launch: Launch::Local(launch),
            offline_lines: mpsc::channel().1,
            offline_tx: OfflineTx,
        })
    }

    pub(crate) fn remote(config: SshExecConfig, notify: WakeCallback) -> Self {
        Self {
            client: ClientHost::new(notify),
            preflight: None,
            pending: None,
            launch: Launch::Ssh(config),
            offline_lines: mpsc::channel().1,
            offline_tx: OfflineTx,
        }
    }

    pub(crate) fn connect_remote(&mut self, target: RemoteTarget) -> io::Result<u64> {
        let Launch::Ssh(config) = &self.launch else {
            return Err(io::Error::other("SSH runtime configuration is missing"));
        };
        let connection = self.client.spawn_ssh_candidate(config, target)?;
        let generation = connection.generation;
        self.client.promote(connection);
        Ok(generation)
    }

    pub(crate) fn disconnect_remote(&mut self) {
        self.cancel_switch();
        self.client.disconnect();
    }

    pub(crate) fn active_parts(&mut self) -> (&mpsc::Receiver<String>, &mut dyn RuntimeTx) {
        match self.client.active_mut() {
            Some(connection) => connection.stream.parts(),
            None => (&self.offline_lines, &mut self.offline_tx),
        }
    }

    pub(crate) fn active_pid(&self) -> Option<u32> {
        self.client
            .active()
            .map(|connection| connection.stream.pid())
    }

    #[cfg(test)]
    pub(crate) fn child_pid(&self) -> u32 {
        self.active_pid().expect("running fixture")
    }

    pub(crate) fn remote_closed(&self) -> bool {
        matches!(self.launch, Launch::Ssh(_))
            && self
                .client
                .active()
                .is_some_and(|connection| connection.stream.stdout_closed())
    }

    pub(crate) fn write_error(&self) -> Option<String> {
        let error = self.client.active()?.stream.write_error()?;
        let prefix = match self.launch {
            Launch::Ssh(_) => "SSH write failed",
            Launch::Local(_) => "Runtime write failed",
        };
        Some(format!("{prefix}: {error}"))
    }

    pub(crate) fn child_exit(&mut self) -> Option<String> {
        let stream = &mut self.client.active_mut()?.stream;
        match stream.try_wait() {
            Ok(status) => status.map(|status| match status.code() {
                Some(127) if matches!(self.launch, Launch::Ssh(_)) => {
                    "exit status: 127 (remote command not found)".into()
                }
                _ => status.to_string(),
            }),
            Err(_) => Some("could not check runtime process status".into()),
        }
    }

    pub(crate) fn switched_cwd(&self) -> Option<&Path> {
        let active = self.client.active()?;
        match &active.target {
            RuntimeTarget::Local { cwd } if active.generation != 0 => Some(cwd),
            _ => None,
        }
    }

    pub(crate) fn begin(&mut self, target: WorktreeOpenTarget) -> Result<(), &'static str> {
        if let Launch::Local(launch) = &self.launch {
            if let Some(reason) = launch.availability.block() {
                return Err(reason);
            }
        }
        if self.preflight.is_some() || self.pending.is_some() {
            return Err("A checkout is already opening.");
        }
        let (_, tx) = self.active_parts();
        let request_id = tx.next_id();
        send_task_list(tx, &request_id)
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

    pub(crate) fn poll_reapers(&mut self) {
        self.client.poll_reapers();
    }

    pub(crate) fn poll_switch(
        &mut self,
        preflight_response: Option<RpcResponse>,
        source_block: Option<&'static str>,
    ) -> Option<Result<RuntimePromotion, &'static str>> {
        self.client.poll_reapers();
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
                let current = pending.connection.target.clone();
                let generation = pending.connection.generation;
                let previous = self
                    .client
                    .promote(pending.connection)
                    .expect("switch source");
                Some(Ok(RuntimePromotion {
                    previous,
                    current,
                    generation,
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
        let mut connection = match (&self.launch, &target.path) {
            (Launch::Local(launch), CheckoutPath::Local(path)) => {
                let cwd = checkout_spawn_path(path)?;
                let command = local_runtime_command(launch.respawn_command(&cwd)?);
                self.client
                    .spawn_candidate(command, RuntimeTarget::Local { cwd }, None)
            }
            (Launch::Ssh(config), CheckoutPath::Remote(cwd)) => {
                let Some(RuntimeTarget::Ssh(source)) =
                    self.client.active().map(|active| &active.target)
                else {
                    return Err("The SSH runtime is disconnected.");
                };
                let remote = RemoteTarget {
                    host: source.host.clone(),
                    cwd: cwd.clone(),
                };
                self.client.spawn_ssh_candidate(config, remote)
            }
            _ => return Err("The checkout must be on the current runtime host."),
        }
        .map_err(|_| "Could not start the runtime in the selected checkout.")?;
        let remote = matches!(connection.target, RuntimeTarget::Ssh(_));
        let (_, tx) = connection.stream.parts();
        let request_id = tx.next_id();
        let sent = if remote {
            send_remote_initialize(tx, &request_id)
        } else {
            send_initialize(tx, &request_id)
        };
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

    pub(crate) fn cancel_switch(&mut self) {
        self.preflight = None;
        self.discard_pending();
    }

    fn discard_pending(&mut self) {
        if let Some(pending) = self.pending.take() {
            self.client.retire(pending.connection);
        }
    }

    pub(crate) fn shutdown(mut self) -> io::Result<()> {
        self.discard_pending();
        self.client.shutdown()
    }
}

impl PendingRuntimeSwitch {
    fn poll(&mut self) -> Result<Option<(InitializeResult, WorktreeListResult)>, &'static str> {
        ensure_running(&mut self.connection.stream)?;
        for _ in 0..MAX_CANDIDATE_LINES_PER_TICK {
            let line = match self.connection.stream.parts().0.try_recv() {
                Ok(line) => line,
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    return Err("The new runtime closed its connection before verification.");
                }
            };
            if line.starts_with(RUNTIME_STDERR_PREFIX) {
                if self.buffered_stderr_lines < MAX_PRE_PROMOTION_STDERR_LINES {
                    self.buffered_stderr_lines += 1;
                    let line = if matches!(self.connection.target, RuntimeTarget::Ssh(_)) {
                        sanitize_remote_display(&line)
                    } else {
                        line
                    };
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
                    if matches!(self.connection.target, RuntimeTarget::Ssh(_))
                        && initialize.protocol_version != protocol::PROTOCOL_VERSION
                    {
                        return Err("SSH protocol version mismatch. Upgrade the remote Codelia runtime to a compatible version.");
                    }
                    let (_, tx) = self.connection.stream.parts();
                    let id = tx.next_id();
                    send_worktree_list(tx, &id)
                        .map_err(|_| "Could not send worktree.list to the new runtime.")?;
                    self.request_id = id;
                    self.phase = SwitchPhase::AwaitingWorktreeVerify(Box::new(initialize));
                    self.deadline = Instant::now() + RPC_TIMEOUT;
                }
                SwitchPhase::AwaitingWorktreeVerify(initialize) => {
                    let list = verified_result::<methods::WorktreeList>(response)
                        .ok_or("The new runtime did not return a valid worktree.list result.")?;
                    self.target.verify(&list)?;
                    ensure_running(&mut self.connection.stream)?;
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

fn ensure_running(stream: &mut StdioCommandStream) -> Result<(), &'static str> {
    if stream.write_error().is_some() {
        return Err("Writing to the new runtime failed before checkout verification.");
    }
    if stream.stdout_closed() {
        return Err("The new runtime closed its connection before verification.");
    }
    match stream.try_wait() {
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
