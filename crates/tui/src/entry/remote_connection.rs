use crate::app::handlers::{
    panels::{request_session_history, request_session_list},
    runtime_response::{
        apply_initialize_result, apply_runtime_msg, request_current_checkout,
        reset_remote_capabilities,
        sandbox::{apply_sandbox_response, send_sandbox_get},
    },
};
use crate::app::runtime::{
    host::RuntimeHost, send_remote_initialize, send_request, send_session_open, RpcResponse,
    RuntimeMsg, RuntimeTx,
};
use crate::app::{state::LogKind, AppState};
use crate::entry::{bootstrap::request_initial_model_list, cli::ResumeMode};
use crate::protocol::{self, methods, ClientRequest, InitializeResult, WorktreeListParams};
use codelia_runtime_client::{
    sanitize_remote_display, valid_remote_absolute_path, ConnectionState,
};
use std::time::{Duration, Instant};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_STARTUP_MESSAGES: usize = 300;
const EXIT_DRAIN_GRACE: Duration = Duration::from_millis(100);

pub(crate) struct RemoteStartup {
    resume: ResumeMode,
    handshake: Option<Handshake>,
    failure: Option<String>,
    exit_drain_deadline: Option<Instant>,
}

struct Handshake {
    generation: u64,
    id: String,
    phase: Phase,
    deadline: Instant,
    early_messages: Vec<RuntimeMsg>,
}

enum Phase {
    Initialize,
    VerifyCheckout(Box<InitializeResult>),
    Sandbox,
    Bind {
        session_id: String,
        initial_resume: bool,
    },
}

impl RemoteStartup {
    pub(crate) fn new(resume: ResumeMode) -> Self {
        Self {
            resume,
            handshake: None,
            failure: None,
            exit_drain_deadline: None,
        }
    }

    pub(crate) fn connect(&mut self, app: &mut AppState, host: &mut RuntimeHost, now: Instant) {
        reset_remote_capabilities(app);
        let remote = app.remote.as_mut().expect("SSH connection state");
        remote.awaiting_initialize = true;
        remote.startup_diagnostic = None;
        remote.startup_stderr.clear();
        let reconnecting = std::mem::take(&mut remote.reconnect_requested);
        let warn_interrupted = reconnecting && remote.interrupted_run;
        remote.state = if reconnecting {
            remote.reconnect_attempt = remote.reconnect_attempt.saturating_add(1);
            ConnectionState::Reconnecting {
                attempt: remote.reconnect_attempt,
            }
        } else {
            ConnectionState::Connecting
        };
        let target = remote.target.clone();
        if warn_interrupted {
            app.push_line(
                LogKind::Status,
                "The previous SSH runtime may still be shutting down on the remote host.",
            );
        }
        let generation = match host.connect_remote(target) {
            Ok(generation) => generation,
            Err(error) => {
                self.disconnect(app, host, format!("Could not start SSH. {error}. Check that the local ssh executable is available and the remote command can start."));
                return;
            }
        };
        app.remote.as_mut().expect("SSH connection state").state = ConnectionState::Handshaking;
        let (_, tx) = host.active_parts();
        let id = tx.next_id();
        if let Err(error) = send_remote_initialize(tx, &id) {
            // The host reports the writer error during poll, after draining stderr.
            app.push_error_report("SSH initialize send error", error.to_string());
        }
        self.handshake = Some(Handshake {
            generation,
            id,
            phase: Phase::Initialize,
            deadline: now + STARTUP_TIMEOUT,
            early_messages: Vec::new(),
        });
    }

    pub(super) fn owns_startup_messages(&self) -> bool {
        self.handshake.is_some() || self.failure.is_some()
    }

    pub(super) fn handle_message(
        &mut self,
        app: &mut AppState,
        msg: RuntimeMsg,
        tx: &mut dyn RuntimeTx,
        now: Instant,
    ) -> bool {
        if self.failure.is_some() {
            return false;
        }
        let Some(mut handshake) = self.handshake.take() else {
            return apply_runtime_msg(app, msg, tx);
        };
        let response = match msg {
            RuntimeMsg::RpcResponse(response) if response.id == handshake.id => response,
            RuntimeMsg::Ignored | RuntimeMsg::RpcResponse(_) => {
                self.handshake = Some(handshake);
                return false;
            }
            message
                if matches!(
                    handshake.phase,
                    Phase::Initialize | Phase::VerifyCheckout(_)
                ) =>
            {
                if handshake.early_messages.len() == MAX_STARTUP_MESSAGES {
                    self.failure = Some(
                        "The SSH runtime emitted too many messages before workspace verification."
                            .into(),
                    );
                } else {
                    handshake.early_messages.push(message);
                }
                self.handshake = Some(handshake);
                return false;
            }
            message => {
                self.handshake = Some(handshake);
                return apply_runtime_msg(app, message, tx);
            }
        };
        match self.advance(app, tx, &mut handshake, response) {
            Ok(true) => {
                handshake.deadline = now + STARTUP_TIMEOUT;
                self.handshake = Some(handshake);
            }
            Ok(false) => {}
            Err(reason) => self.failure = Some(reason),
        }
        true
    }

    fn advance(
        &mut self,
        app: &mut AppState,
        tx: &mut dyn RuntimeTx,
        handshake: &mut Handshake,
        response: RpcResponse,
    ) -> Result<bool, String> {
        match &handshake.phase {
            Phase::Initialize => {
                let initialize = remote_initialize_result(response)?;
                app.remote
                    .as_mut()
                    .expect("SSH connection state")
                    .awaiting_initialize = false;
                if initialize
                    .server_capabilities
                    .as_ref()
                    .and_then(|caps| caps.supports_worktree_management)
                    != Some(true)
                {
                    return Err("The SSH runtime does not support workspace verification. Upgrade Codelia on the remote host.".into());
                }
                let id = tx.next_id();
                send_request::<methods::WorktreeList>(
                    tx,
                    &id,
                    &WorktreeListParams {
                        workspace_only: Some(true),
                    },
                )
                .map_err(|_| "Could not verify the SSH runtime workspace.".to_owned())?;
                handshake.id = id;
                handshake.phase = Phase::VerifyCheckout(Box::new(initialize));
                return Ok(true);
            }
            Phase::VerifyCheckout(initialize) => {
                let list = decode::<methods::WorktreeList>(response)
                    .ok_or("The SSH runtime did not confirm its workspace root.")?;
                if !valid_remote_absolute_path(&list.current_workspace_root) {
                    return Err("The SSH runtime returned an invalid workspace root. SSH remote runtime requires an absolute POSIX path starting with '/'."
                        .into());
                }
                let remote = app.remote.as_mut().expect("SSH connection state");
                if remote
                    .workspace_root
                    .as_ref()
                    .is_some_and(|root| *root != list.current_workspace_root)
                {
                    return Err("The SSH runtime reported a different workspace root. Reconnect to the original checkout or start a new TUI for this workspace.".into());
                }
                remote.workspace_root = Some(list.current_workspace_root.clone());
                apply_initialize_result(app, initialize);
                for message in handshake.early_messages.drain(..) {
                    apply_runtime_msg(app, message, tx);
                }
                if app.runtime_info.supports_sandbox_mode_management {
                    handshake.id = send_sandbox_get(tx)?;
                    handshake.phase = Phase::Sandbox;
                    return Ok(true);
                }
            }
            Phase::Sandbox => {
                apply_sandbox_response(app, response);
            }
            Phase::Bind {
                session_id,
                initial_resume,
            } => {
                let opened = decode::<methods::SessionOpen>(response)
                    .filter(|opened| opened.session_id == *session_id);
                if let Some(opened) = opened {
                    app.bind_remote_session(Some(opened.session_id));
                    if *initial_resume {
                        request_session_history(app, tx, session_id);
                    }
                } else if *initial_resume {
                    app.push_line(LogKind::Error, "Could not open the requested remote session. Continuing without a session.");
                } else {
                    return Err("The SSH runtime could not rebind the saved session. Check that it is available in this remote workspace.".into());
                }
                self.finish(app, tx, handshake.generation);
                return Ok(false);
            }
        }
        let remote = app.remote.as_ref().expect("SSH connection state");
        let initial_resume =
            remote.bound_session_id.is_none() && matches!(self.resume, ResumeMode::Id(_));
        let session = remote
            .bound_session_id
            .clone()
            .or_else(|| match &self.resume {
                ResumeMode::Id(session) => Some(session.clone()),
                _ => None,
            });
        if let Some(session_id) = session {
            let id = tx.next_id();
            send_session_open(tx, &id, &session_id)
                .map_err(|_| "Could not send session.open to the SSH runtime.".to_owned())?;
            handshake.id = id;
            handshake.phase = Phase::Bind {
                session_id,
                initial_resume,
            };
            Ok(true)
        } else {
            self.finish(app, tx, handshake.generation);
            Ok(false)
        }
    }

    fn finish(&mut self, app: &mut AppState, tx: &mut dyn RuntimeTx, generation: u64) {
        let remote = app.remote.as_mut().expect("SSH connection state");
        remote.state = ConnectionState::Connected { generation };
        remote.interrupted_run = false;
        request_initial_model_list(app, tx);
        request_current_checkout(app, tx);
        if let ResumeMode::Picker(scope) = std::mem::replace(&mut self.resume, ResumeMode::None) {
            request_session_list(app, tx, scope);
        }
    }

    pub(super) fn poll(
        &mut self,
        app: &mut AppState,
        host: &mut RuntimeHost,
        ended: Option<(String, bool)>,
        now: Instant,
    ) -> bool {
        let reason = self.failure.take().or_else(|| {
            if let Some((ended, drained)) = ended {
                // stdout and stderr use independent readers. Let diagnostic lines
                // and the last RPC replies drain, even if try_wait saw exit first.
                // Descendants can retain a pipe, so bound the drain wait.
                if !drained
                    && now
                        < *self
                            .exit_drain_deadline
                            .get_or_insert(now + EXIT_DRAIN_GRACE)
                {
                    return None;
                }
                return Some(
                    match self.handshake.as_ref().map(|handshake| &handshake.phase) {
                        Some(Phase::Initialize) => startup_exit_message(&ended),
                        Some(_) => format!("SSH closed while synchronizing the runtime ({ended})."),
                        None => format!("SSH connection closed ({ended})."),
                    },
                );
            }
            let handshake = self
                .handshake
                .as_ref()
                .filter(|handshake| now >= handshake.deadline)?;
            Some(match handshake.phase {
                Phase::Initialize => startup_exit_message("initialize timed out"),
                Phase::VerifyCheckout(_) => {
                    "SSH runtime timed out while verifying its workspace root.".into()
                }
                Phase::Sandbox => "SSH runtime timed out during sandbox.get.".into(),
                Phase::Bind { .. } => "SSH runtime timed out during session.open.".into(),
            })
        });
        let remote = app.remote.as_ref().expect("SSH connection state");
        let reconnect = remote.reconnect_requested;
        let reason = reason.or_else(|| {
            (reconnect && matches!(remote.state, ConnectionState::Connected { .. }))
                .then(|| "Reconnecting at your request.".into())
        });
        let disconnected = reason.is_some();
        if let Some(reason) = reason {
            self.disconnect(app, host, reason);
        }
        if reconnect {
            self.connect(app, host, now);
        }
        disconnected || reconnect
    }

    fn disconnect(&mut self, app: &mut AppState, host: &mut RuntimeHost, reason: String) {
        self.handshake = None;
        self.failure = None;
        self.exit_drain_deadline = None;
        host.disconnect_remote();
        let remote = app.remote.as_ref().expect("SSH connection state");
        let mut reason = reason;
        if let Some(diagnostic) = remote.startup_diagnostic {
            reason.push(' ');
            reason.push_str(diagnostic);
        }
        if !remote.startup_stderr.is_empty() {
            reason.push_str("\nSSH startup stderr:");
            for line in &remote.startup_stderr {
                reason.push('\n');
                reason.push_str(line);
            }
        }
        app.remote_disconnected(reason);
    }
}

fn decode<R: ClientRequest>(response: RpcResponse) -> Option<R::Result> {
    if response.error.is_some() {
        return None;
    }
    protocol::decode_result::<R>(response.result?).ok()
}

fn remote_initialize_result(response: RpcResponse) -> Result<InitializeResult, String> {
    let result = decode::<methods::Initialize>(response).ok_or_else(|| {
        "SSH runtime returned an invalid initialize result. Install or upgrade Codelia on the remote host and check the remote command.".to_owned()
    })?;
    if result.protocol_version != protocol::PROTOCOL_VERSION {
        let actual: String = sanitize_remote_display(&result.protocol_version)
            .chars()
            .take(40)
            .collect();
        return Err(format!(
            "SSH protocol version mismatch (local {}, remote {actual}). Upgrade Codelia on the remote host or use a matching local version.",
            protocol::PROTOCOL_VERSION
        ));
    }
    Ok(result)
}

fn startup_exit_message(reason: &str) -> String {
    format!(
        "SSH closed before initialize ({reason}). Check SSH authentication and the known_hosts entry, then verify Codelia is installed and the remote command is on PATH."
    )
}
